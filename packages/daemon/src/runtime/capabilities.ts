import { createHash } from 'node:crypto';
import type {
  DetectedHarness,
  ExternalVisibility,
  HarnessRemoteAgentSummary,
  ObservationGranularity,
  ObservationMode,
  SourceAvailability,
  SourceCapabilityProfile,
  SourceKind,
} from '@multiharness/protocol';
import type { SqliteStore } from '../store/sqliteStore.js';

export function capabilityScopeKey(hostId: string, accountScope: string, sourceKind: SourceKind): string {
  return JSON.stringify([hostId, accountScope, sourceKind]);
}

export interface CapabilityQuery {
  hostId: string;
  sourceKind?: SourceKind;
  accountScope?: string;
  version?: string;
  configHash?: string;
}

export interface ProbeLocalCapabilitiesOptions {
  hostId: string;
  harnesses: DetectedHarness[];
  accountScope?: string;
  orcaEnabled?: boolean;
  orcaVersion?: string;
  orcaAvailable?: boolean;
  antigravityConfigured?: boolean;
  harnessRemoteAgents?: HarnessRemoteAgentSummary[];
  simulated?: boolean;
}

function hashConfig(parts: unknown): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/**
 * Persists and queries SourceCapabilityProfile entries per (hostId, accountScope, sourceKind),
 * invalidating stale entries whenever version, accountScope, or configHash changes.
 */
export class CapabilityRegistry {
  constructor(
    private readonly store: SqliteStore,
    private readonly now: () => number = () => Date.now(),
  ) {}

  record(profile: SourceCapabilityProfile): SourceCapabilityProfile {
    const scopeKey = profile.scopeKey || capabilityScopeKey(profile.hostId, profile.accountScope, profile.sourceKind);
    const normalized: SourceCapabilityProfile = {
      ...profile,
      scopeKey,
      verifiedAt: profile.verifiedAt || new Date(this.now()).toISOString(),
    };
    this.store.upsertSourceCapability(normalized);
    return normalized;
  }

  recordHostCapabilities(hostId: string, profiles: SourceCapabilityProfile[]): SourceCapabilityProfile[] {
    const recorded: SourceCapabilityProfile[] = [];
    this.store.withTransaction(() => {
      const existing = this.store.listSourceCapabilities(hostId);
      const nextByKey = new Map<string, SourceCapabilityProfile>();
      for (const profile of profiles) {
        if (profile.hostId !== hostId) continue;
        const scopeKey = profile.scopeKey || capabilityScopeKey(hostId, profile.accountScope, profile.sourceKind);
        const normalized: SourceCapabilityProfile = {
          ...profile,
          scopeKey,
          verifiedAt: profile.verifiedAt || new Date(this.now()).toISOString(),
        };
        nextByKey.set(scopeKey, normalized);
        recorded.push(normalized);
      }

      // Remove stale profiles for this host when accountScope, version, or configHash changed
      // or a source is no longer present in the new snapshot.
      const keepOthers = existing.filter((item) => {
        const replacement = nextByKey.get(item.scopeKey);
        if (!replacement) return false;
        return (
          item.version === replacement.version &&
          item.accountScope === replacement.accountScope &&
          item.configHash === replacement.configHash
        );
      });

      if (keepOthers.length !== existing.length) {
        this.store.deleteSourceCapabilities(hostId);
      }
      for (const profile of recorded) {
        this.store.upsertSourceCapability(profile);
      }
    });
    return recorded;
  }

  get(query: CapabilityQuery & { sourceKind: SourceKind }): SourceCapabilityProfile | undefined {
    const accountScope = query.accountScope ?? 'default';
    const scopeKey = capabilityScopeKey(query.hostId, accountScope, query.sourceKind);
    const all = this.store.listSourceCapabilities(query.hostId);
    const found = all.find((item) => item.scopeKey === scopeKey);
    if (!found) return undefined;

    if (
      (query.version !== undefined && found.version !== query.version) ||
      (query.configHash !== undefined && found.configHash !== query.configHash)
    ) {
      this.invalidate({
        hostId: query.hostId,
        sourceKind: query.sourceKind,
        accountScope,
      });
      return undefined;
    }

    return found;
  }

  query(filter: CapabilityQuery): SourceCapabilityProfile[] {
    const all = this.store.listSourceCapabilities(filter.hostId);
    const staleKeys = new Set<string>();
    const matched: SourceCapabilityProfile[] = [];

    for (const item of all) {
      if (filter.sourceKind && item.sourceKind !== filter.sourceKind) continue;
      if (filter.accountScope !== undefined && item.accountScope !== filter.accountScope) {
        staleKeys.add(item.scopeKey);
        continue;
      }
      if (
        (filter.version !== undefined && item.version !== filter.version) ||
        (filter.configHash !== undefined && item.configHash !== filter.configHash)
      ) {
        staleKeys.add(item.scopeKey);
        continue;
      }
      matched.push(item);
    }

    if (staleKeys.size > 0) {
      this.removeScopeKeys(filter.hostId, staleKeys);
    }
    return matched;
  }

  invalidate(filter: {
    hostId: string;
    sourceKind?: SourceKind;
    accountScope?: string;
  }): number {
    const all = this.store.listSourceCapabilities(filter.hostId);
    const staleKeys = new Set<string>();
    for (const item of all) {
      if (filter.sourceKind && item.sourceKind !== filter.sourceKind) continue;
      if (filter.accountScope !== undefined && item.accountScope !== filter.accountScope) continue;
      staleKeys.add(item.scopeKey);
    }
    if (staleKeys.size > 0) {
      this.removeScopeKeys(filter.hostId, staleKeys);
    }
    return staleKeys.size;
  }

  list(hostId?: string): SourceCapabilityProfile[] {
    return this.store.listSourceCapabilities(hostId);
  }

  private removeScopeKeys(hostId: string, removeKeys: Set<string>): void {
    this.store.withTransaction(() => {
      const remaining = this.store.listSourceCapabilities(hostId).filter((item) => !removeKeys.has(item.scopeKey));
      this.store.deleteSourceCapabilities(hostId);
      for (const item of remaining) {
        this.store.upsertSourceCapability(item);
      }
    });
  }
}

function buildProfile(params: {
  hostId: string;
  accountScope: string;
  sourceKind: SourceKind;
  harness?: DetectedHarness['kind'];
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
}): SourceCapabilityProfile {
  return {
    scopeKey: capabilityScopeKey(params.hostId, params.accountScope, params.sourceKind),
    hostId: params.hostId,
    accountScope: params.accountScope,
    sourceKind: params.sourceKind,
    harness: params.harness,
    version: params.version,
    configHash: params.configHash,
    canDiscover: params.canDiscover,
    canReadReplay: params.canReadReplay,
    canFollowReadonly: params.canFollowReadonly,
    canContinueSameThread: params.canContinueSameThread,
    canReleaseHandoff: params.canReleaseHandoff,
    nativeVisibility: params.nativeVisibility,
    canLocateExact: params.canLocateExact,
    backgroundHistoryIsolation: params.backgroundHistoryIsolation,
    observationMode: params.observationMode,
    granularity: params.granularity,
    availability: params.availability,
    failureReason: params.failureReason,
    verifiedAt: params.verifiedAt,
    ...(params.isSimulated ? { isSimulated: true } : {}),
  };
}

/**
 * Probes local detected harnesses and optional sources into SourceCapabilityProfile records.
 * Never claims realtime follow or native visibility sync without verified runtime evidence.
 */
export function probeLocalCapabilities(opts: ProbeLocalCapabilitiesOptions): SourceCapabilityProfile[] {
  const accountScope = opts.accountScope ?? 'default';
  const verifiedAt = new Date().toISOString();
  const isSimulated = opts.simulated ? true : undefined;
  const profiles: SourceCapabilityProfile[] = [];

  const codex = opts.harnesses.find((h) => h.kind === 'codex');
  const codexInstalled = Boolean(codex?.binaryPath);
  const codexReady = Boolean(codex?.available && codex?.acp);
  const codexAvailability: SourceAvailability = !codexInstalled
    ? 'not_installed'
    : !codex?.acp
      ? 'unsupported_protocol'
      : codex.available
        ? 'ready'
        : 'unverified';
  const codexConfigHash = hashConfig({
    kind: 'codex',
    binaryPath: codex?.binaryPath,
    version: codex?.version,
    acp: codex?.acp,
    available: codex?.available,
    accountScope,
  });

  // Codex CLI & Codex Desktop are emitted separately; realtime follow and native visibility
  // stay conservative until verified by runtime roundtrip observation.
  for (const sourceKind of ['codex_desktop', 'codex_cli'] as const) {
    profiles.push(
      buildProfile({
        hostId: opts.hostId,
        accountScope,
        sourceKind,
        harness: 'codex',
        version: codex?.version,
        configHash: codexConfigHash,
        canDiscover: codexReady,
        canReadReplay: codexReady,
        canFollowReadonly: false,
        canContinueSameThread: codexReady,
        canReleaseHandoff: codexReady,
        nativeVisibility: 'unverified',
        canLocateExact: codexInstalled,
        backgroundHistoryIsolation: 'unverified',
        observationMode: codexReady ? 'manual_preview' : 'unavailable',
        granularity: codexReady ? 'truncated_snapshot' : 'none',
        availability: codexAvailability,
        failureReason: codexReady ? undefined : codex?.note,
        verifiedAt,
        isSimulated,
      }),
    );
  }

  // Antigravity Desktop and Antigravity CLI are strictly separated; CLI has no proven same-thread ACP write.
  const agConfigured = Boolean(opts.antigravityConfigured);
  const agHash = hashConfig({ kind: 'antigravity', antigravityConfigured: agConfigured, accountScope });
  profiles.push(
    buildProfile({
      hostId: opts.hostId,
      accountScope,
      sourceKind: 'antigravity_desktop',
      configHash: agHash,
      canDiscover: agConfigured,
      canReadReplay: agConfigured,
      canFollowReadonly: false,
      canContinueSameThread: false,
      canReleaseHandoff: false,
      nativeVisibility: 'unverified',
      canLocateExact: agConfigured,
      backgroundHistoryIsolation: 'not_applicable',
      observationMode: agConfigured ? 'index_only' : 'unavailable',
      granularity: agConfigured ? 'metadata_only' : 'none',
      availability: agConfigured ? 'ready' : 'unauthorized',
      failureReason: agConfigured ? undefined : 'Antigravity Desktop 尚未配置项目绑定与 Hook 授权。',
      verifiedAt,
      isSimulated,
    }),
  );
  const agCli = opts.harnesses.find((h) => h.kind === 'antigravity');
  if (!agCli) {
    profiles.push(
      buildProfile({
        hostId: opts.hostId,
        accountScope,
        sourceKind: 'antigravity_cli',
        configHash: agHash,
        canDiscover: agConfigured,
        canReadReplay: false,
        canFollowReadonly: false,
        canContinueSameThread: false,
        canReleaseHandoff: false,
        nativeVisibility: 'unverified',
        canLocateExact: false,
        backgroundHistoryIsolation: 'not_applicable',
        observationMode: agConfigured ? 'index_only' : 'unavailable',
        granularity: 'none',
        availability: agConfigured ? 'unsupported_protocol' : 'unverified',
        failureReason: 'agy acp / resume 仅支持导入副本，不支持原线程直接接管或实时跟随。',
        verifiedAt,
        isSimulated,
      }),
    );
  } else {
    const agCliInstalled = Boolean(agCli.binaryPath);
    const agCliLoggedIn = Boolean(agCliInstalled && agCli.available);
    const agCliAcp = Boolean(agCliLoggedIn && agCli.acp);
    const agCliAvailability: SourceAvailability = !agCliInstalled
      ? 'not_installed'
      : !agCliLoggedIn
        ? 'not_logged_in'
        : agCliAcp
          ? 'ready'
          : 'unsupported_protocol';
    profiles.push(
      buildProfile({
        hostId: opts.hostId,
        accountScope,
        sourceKind: 'antigravity_cli',
        harness: 'antigravity',
        version: agCli.version,
        configHash: hashConfig({
          kind: 'antigravity_cli',
          binaryPath: agCli.binaryPath,
          version: agCli.version,
          available: agCli.available,
          acp: agCli.acp,
          accountScope,
        }),
        canDiscover: agCliAcp,
        canReadReplay: false,
        canFollowReadonly: false,
        canContinueSameThread: agCliAcp,
        canReleaseHandoff: agCliAcp,
        nativeVisibility: 'unverified',
        canLocateExact: agCliLoggedIn,
        backgroundHistoryIsolation: agCliLoggedIn ? 'may_leave_trace' : 'not_applicable',
        observationMode: agCliAcp ? 'index_only' : 'unavailable',
        granularity: agCliAcp ? 'metadata_only' : 'none',
        availability: agCliAvailability,
        failureReason: agCliAcp
          ? undefined
          : !agCliInstalled
            ? agCli.note
            : !agCliLoggedIn
              ? agCli.note || 'Antigravity CLI (agy) 未登录或未就绪。'
              : 'agy acp 未就绪或未启用原生会话接口。',
        verifiedAt,
        isSimulated,
      }),
    );
  }

  // DSH: single history source regardless of local model name (Qwen/DeepSeek/Gemma etc.).
  const dsh = opts.harnesses.find((h) => h.kind === 'deepseek');
  const dshInstalled = Boolean(dsh?.binaryPath);
  const dshReady = Boolean(dsh?.available && dsh?.acp);
  const dshAvailability: SourceAvailability = !dshInstalled
    ? 'not_installed'
    : !dsh?.available
      ? 'unverified'
      : !dsh?.acp
        ? 'unsupported_protocol'
        : 'ready';
  profiles.push(
    buildProfile({
      hostId: opts.hostId,
      accountScope,
      sourceKind: 'dsh',
      harness: 'deepseek',
      version: dsh?.version,
      configHash: hashConfig({
        kind: 'dsh',
        binaryPath: dsh?.binaryPath,
        version: dsh?.version,
        defaultModel: dsh?.defaultModel,
        available: dsh?.available,
        acp: dsh?.acp,
        accountScope,
      }),
      canDiscover: dshReady,
      canReadReplay: false,
      canFollowReadonly: false,
      canContinueSameThread: dshReady,
      canReleaseHandoff: dshReady,
      nativeVisibility: 'unverified',
      canLocateExact: dshInstalled,
      backgroundHistoryIsolation: 'unverified',
      observationMode: dshReady ? 'index_only' : 'unavailable',
      granularity: dshReady ? 'metadata_only' : 'none',
      availability: dshAvailability,
      failureReason: dshReady ? undefined : dsh?.note,
      verifiedAt,
      isSimulated,
    }),
  );

  // Gemini CLI: explicitly distinguish not_logged_in vs ready.
  const gemini = opts.harnesses.find((h) => h.kind === 'gemini');
  const geminiInstalled = Boolean(gemini?.binaryPath);
  const geminiLoggedIn = Boolean(geminiInstalled && gemini?.available);
  const geminiAvailability: SourceAvailability = !geminiInstalled
    ? 'not_installed'
    : !geminiLoggedIn
      ? 'not_logged_in'
      : 'ready';
  profiles.push(
    buildProfile({
      hostId: opts.hostId,
      accountScope,
      sourceKind: 'gemini_cli',
      harness: 'gemini',
      version: gemini?.version,
      configHash: hashConfig({
        kind: 'gemini',
        binaryPath: gemini?.binaryPath,
        version: gemini?.version,
        available: gemini?.available,
        acp: gemini?.acp,
        accountScope,
      }),
      canDiscover: geminiLoggedIn,
      canReadReplay: false,
      canFollowReadonly: false,
      canContinueSameThread: Boolean(geminiLoggedIn && gemini?.acp),
      canReleaseHandoff: Boolean(geminiLoggedIn && gemini?.acp),
      nativeVisibility: 'unverified',
      canLocateExact: geminiLoggedIn,
      backgroundHistoryIsolation: 'may_leave_trace',
      observationMode: geminiLoggedIn ? 'index_only' : 'unavailable',
      granularity: geminiLoggedIn ? 'metadata_only' : 'none',
      availability: geminiAvailability,
      failureReason: geminiLoggedIn ? undefined : gemini?.note || 'Gemini CLI 未登录或未配置凭据。',
      verifiedAt,
      isSimulated,
    }),
  );

  // Harness Remote Bridge
  const remote = opts.harnesses.find((h) => h.kind === 'harness_remote');
  const remoteAgents = opts.harnessRemoteAgents ?? [];
  const remoteConfigured = Boolean(remote?.binaryPath);
  const remoteReady = Boolean(remote?.available && (remoteAgents.length > 0 || !opts.harnessRemoteAgents));
  const remoteAvailability: SourceAvailability = !remoteConfigured
    ? 'not_installed'
    : remoteReady
      ? 'ready'
      : 'offline';
  profiles.push(
    buildProfile({
      hostId: opts.hostId,
      accountScope,
      sourceKind: 'harness_remote',
      harness: 'harness_remote',
      version: remote?.version,
      configHash: hashConfig({
        kind: 'harness_remote',
        binaryPath: remote?.binaryPath,
        agents: remoteAgents.map((a) => `${a.id}:${a.state}`),
        available: remote?.available,
        accountScope,
      }),
      canDiscover: remoteReady,
      canReadReplay: remoteReady,
      canFollowReadonly: false,
      canContinueSameThread: remoteReady,
      canReleaseHandoff: false,
      nativeVisibility: 'unverified',
      canLocateExact: false,
      backgroundHistoryIsolation: 'unverified',
      observationMode: remoteReady ? 'snapshot_poll' : 'unavailable',
      granularity: remoteReady ? 'full_turn' : 'none',
      availability: remoteAvailability,
      failureReason: remoteReady ? undefined : remote?.note,
      verifiedAt,
      isSimulated,
    }),
  );

  if (opts.orcaEnabled) {
    const orcaReady = Boolean(opts.orcaAvailable);
    profiles.push(
      buildProfile({
        hostId: opts.hostId,
        accountScope,
        sourceKind: 'orca',
        version: opts.orcaVersion,
        configHash: hashConfig({
          kind: 'orca',
          orcaEnabled: true,
          orcaVersion: opts.orcaVersion,
          orcaAvailable: orcaReady,
          accountScope,
        }),
        canDiscover: orcaReady,
        canReadReplay: false,
        canFollowReadonly: false,
        canContinueSameThread: false,
        canReleaseHandoff: false,
        nativeVisibility: 'not_applicable',
        canLocateExact: orcaReady,
        backgroundHistoryIsolation: 'not_applicable',
        observationMode: orcaReady ? 'index_only' : 'unavailable',
        granularity: orcaReady ? 'metadata_only' : 'none',
        availability: orcaReady ? 'ready' : 'not_installed',
        failureReason: orcaReady ? undefined : '未检测到可用的 Orca CLI。',
        verifiedAt,
        isSimulated,
      }),
    );
  }

  return profiles;
}

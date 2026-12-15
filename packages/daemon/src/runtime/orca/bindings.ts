import crypto from 'node:crypto';
import path from 'node:path';
import {
  directoryKey,
  type OrcaAgentObservation,
  type OrcaBinding,
  type OrcaBindingRequest,
  type OrcaWorktreeCandidate,
} from '@multiharness/protocol';
import type { SqliteStore } from '../../store/sqliteStore.js';

const BUSY_AGENT_STATUSES = new Set([
  'running',
  'busy',
  'active',
  'working',
  'awaiting_approval',
  'awaiting_input',
  'streaming',
  'executing',
]);

function normalizePathForCompare(cwd: string): string {
  const isWin = /^[a-z]:[\\/]|^\\\\/i.test(cwd);
  const paths = isWin ? path.win32 : path.posix;
  const normalized = paths.normalize(cwd.trim()).replace(/[\\/]+$/, '');
  return isWin ? normalized.toLowerCase() : normalized;
}

function isAbsoluteAny(cwd: string): boolean {
  if (!cwd || /[\0\r\n]/.test(cwd)) return false;
  return path.posix.isAbsolute(cwd) || /^[a-z]:[\\/]|^\\\\/i.test(cwd);
}

export interface BindOrcaInput {
  connectionId: string;
  orcaHostId: string;
  mhHostId: string;
  realCwd: string;
  groupId?: string;
  orcaWorkspaceId?: string;
  instanceId?: string;
  repoId?: string;
  commit?: string;
  expectedVersion?: number;
}

export interface WorktreeOwnershipInfo {
  manager: 'hub' | 'orca' | 'external' | 'unknown';
  busy?: boolean;
  reason?: string;
}

/**
 * Manages explicit user-confirmed Orca host & workspace bindings and exposes
 * worktree ownership/busy status so ProjectGit never conflicts with Orca trees.
 */
export class OrcaBindingManager {
  private readonly observationsByConnection = new Map<string, OrcaAgentObservation[]>();

  constructor(
    private readonly store: SqliteStore,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  listBindings(includeRevoked = false): OrcaBinding[] {
    const all = this.store.listExternalBindings<OrcaBinding>('orca');
    return includeRevoked ? all : all.filter((b) => b.status !== 'revoked');
  }

  getBinding(bindingId: string): OrcaBinding | null {
    const binding = this.store.getExternalBinding<OrcaBinding>(bindingId);
    return binding && 'orcaHostId' in binding ? binding : null;
  }

  bind(input: BindOrcaInput): OrcaBinding {
    if (!input.connectionId?.trim() || !input.orcaHostId?.trim() || !input.mhHostId?.trim()) {
      throw new Error('Orca 绑定需要有效的 connectionId、orcaHostId 与 mhHostId。');
    }
    if (!isAbsoluteAny(input.realCwd)) {
      throw new Error('Orca 绑定必须指定执行设备上的绝对目录路径。');
    }

    const normalizedCwd = normalizePathForCompare(input.realCwd);
    const all = this.store.listExternalBindings<OrcaBinding>('orca');
    const existing = all.find(
      (b) =>
        b.connectionId === input.connectionId &&
        b.orcaHostId === input.orcaHostId &&
        b.mhHostId === input.mhHostId &&
        (b.orcaWorkspaceId ?? '') === (input.orcaWorkspaceId ?? '') &&
        normalizePathForCompare(b.realCwd) === normalizedCwd,
    );

    if (existing) {
      // Idempotent repeat bind when active and fields match without a conflicting version.
      const sameFields =
        existing.status === 'active' &&
        (existing.groupId ?? undefined) === (input.groupId ?? undefined) &&
        (existing.instanceId ?? undefined) === (input.instanceId ?? undefined) &&
        (existing.repoId ?? undefined) === (input.repoId ?? undefined) &&
        (existing.commit ?? undefined) === (input.commit ?? undefined);
      if (sameFields && (input.expectedVersion === undefined || input.expectedVersion === existing.bindingVersion)) {
        return existing;
      }
      if (input.expectedVersion !== undefined && input.expectedVersion !== existing.bindingVersion) {
        throw new Error('Orca 绑定版本已变化，请刷新后重试。');
      }
      const updated: OrcaBinding = {
        ...existing,
        groupId: input.groupId,
        instanceId: input.instanceId,
        repoId: input.repoId,
        commit: input.commit,
        realCwd: input.realCwd.trim(),
        bindingVersion: existing.bindingVersion + 1,
        status: 'active',
        confirmedAt: this.now(),
      };
      this.store.upsertExternalBinding(updated.bindingId, 'orca', updated.mhHostId, updated, updated.confirmedAt);
      return updated;
    }

    // Never merge bindings across different mhHostIds or workspaces automatically.
    const bindingId = `orca_${crypto.randomUUID().slice(0, 12)}`;
    const binding: OrcaBinding = {
      bindingId,
      connectionId: input.connectionId.trim(),
      orcaHostId: input.orcaHostId.trim(),
      mhHostId: input.mhHostId.trim(),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.orcaWorkspaceId ? { orcaWorkspaceId: input.orcaWorkspaceId } : {}),
      ...(input.instanceId ? { instanceId: input.instanceId } : {}),
      realCwd: input.realCwd.trim(),
      ...(input.repoId ? { repoId: input.repoId } : {}),
      ...(input.commit ? { commit: input.commit } : {}),
      bindingVersion: 1,
      status: 'active',
      confirmedAt: this.now(),
    };
    this.store.upsertExternalBinding(binding.bindingId, 'orca', binding.mhHostId, binding, binding.confirmedAt);
    return binding;
  }

  unbind(bindingId: string, expectedVersion?: number): OrcaBinding {
    const existing = this.getBinding(bindingId);
    if (!existing) {
      throw new Error('未找到指定的 Orca 绑定。');
    }
    if (expectedVersion !== undefined && existing.bindingVersion !== expectedVersion) {
      throw new Error('Orca 绑定版本已变化，请刷新后重试。');
    }
    const revoked: OrcaBinding = {
      ...existing,
      status: 'revoked',
      bindingVersion: existing.bindingVersion + 1,
      confirmedAt: this.now(),
    };
    this.store.upsertExternalBinding(revoked.bindingId, 'orca', revoked.mhHostId, revoked, revoked.confirmedAt);
    return revoked;
  }

  handleRequest(req: OrcaBindingRequest): OrcaBinding {
    if (req.action === 'unbind') {
      if (!req.bindingId) throw new Error('解除 Orca 绑定需要提供 bindingId。');
      return this.unbind(req.bindingId, req.expectedVersion);
    }
    if (req.action === 'bind') {
      return this.bind({
        connectionId: req.connectionId ?? '',
        orcaHostId: req.orcaHostId ?? '',
        mhHostId: req.mhHostId ?? '',
        realCwd: req.realCwd ?? '',
        groupId: req.groupId,
        orcaWorkspaceId: req.orcaWorkspaceId,
        instanceId: req.instanceId,
        repoId: req.repoId,
        commit: req.commit,
        expectedVersion: req.expectedVersion,
      });
    }
    throw new Error('不支持的 Orca 绑定操作。');
  }

  /**
   * Checks live Orca worktrees against active bindings. If instanceId or realCwd drifted
   * for a bound workspace, marks the binding as 'stale' instead of silently re-binding.
   */
  detectDrift(connectionId: string, worktrees: OrcaWorktreeCandidate[]): OrcaBinding[] {
    const updated: OrcaBinding[] = [];
    const active = this.listBindings().filter((b) => b.connectionId === connectionId && b.status === 'active');

    for (const binding of active) {
      if (!binding.orcaWorkspaceId) continue;
      const candidate = worktrees.find(
        (w) => w.orcaHostId === binding.orcaHostId && w.worktreeId === binding.orcaWorkspaceId,
      );
      if (!candidate) continue;

      const instanceDrifted = Boolean(binding.instanceId && candidate.instanceId !== binding.instanceId);
      const pathDrifted = normalizePathForCompare(candidate.path) !== normalizePathForCompare(binding.realCwd);

      if (instanceDrifted || pathDrifted) {
        const stale: OrcaBinding = {
          ...binding,
          status: 'stale',
          bindingVersion: binding.bindingVersion + 1,
          confirmedAt: this.now(),
        };
        this.store.upsertExternalBinding(stale.bindingId, 'orca', stale.mhHostId, stale, stale.confirmedAt);
        updated.push(stale);
      }
    }
    return updated;
  }

  /**
   * Explicitly marks a binding stale when runtime/instance drift is detected out of band.
   */
  markStale(bindingId: string): OrcaBinding {
    const existing = this.getBinding(bindingId);
    if (!existing) throw new Error('未找到指定的 Orca 绑定。');
    const stale: OrcaBinding = {
      ...existing,
      status: 'stale',
      bindingVersion: existing.bindingVersion + 1,
      confirmedAt: this.now(),
    };
    this.store.upsertExternalBinding(stale.bindingId, 'orca', stale.mhHostId, stale, stale.confirmedAt);
    return stale;
  }

  updateObservations(connectionId: string, observations: OrcaAgentObservation[]): void {
    this.observationsByConnection.set(connectionId, [...observations]);
  }

  listObservations(connectionId?: string): OrcaAgentObservation[] {
    if (connectionId) {
      return [...(this.observationsByConnection.get(connectionId) ?? [])];
    }
    return Array.from(this.observationsByConnection.values()).flat();
  }

  getWorktreeOwnership(hostId: string, realCwd: string): WorktreeOwnershipInfo {
    const targetKey = directoryKey({ hostId, cwd: realCwd });
    const bindings = this.listBindings().filter(
      (b) => b.mhHostId === hostId && directoryKey({ hostId: b.mhHostId, cwd: b.realCwd }) === targetKey,
    );

    const active = bindings.find((b) => b.status === 'active');
    if (active) {
      const observations = this.observationsByConnection.get(active.connectionId) ?? [];
      const matchingObs = observations.filter(
        (obs) =>
          !obs.stale &&
          obs.orcaHostId === active.orcaHostId &&
          ((active.instanceId && obs.instanceId === active.instanceId) ||
            (active.orcaWorkspaceId && obs.worktreeId === active.orcaWorkspaceId)),
      );
      const busyObs = matchingObs.find((obs) => BUSY_AGENT_STATUSES.has(obs.status.toLowerCase()));
      if (busyObs) {
        return {
          manager: 'orca',
          busy: true,
          reason: `Orca 工作区正由 ${busyObs.displayName} (${busyObs.status}) 使用中，已阻止冲突写操作。`,
        };
      }
      return {
        manager: 'orca',
        busy: false,
        reason: '该工作区由已确认的 Orca 绑定管理。',
      };
    }

    const stale = bindings.find((b) => b.status === 'stale');
    if (stale) {
      return {
        manager: 'unknown',
        busy: true,
        reason: 'Orca 工作区绑定已失效（实例或路径发生漂移），请先重新核验绑定后再写入。',
      };
    }

    return { manager: 'unknown' };
  }
}

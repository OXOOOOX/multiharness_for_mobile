import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  DEFAULT_ASSISTANT_PROFILE_ID,
  directoryKey,
  type AssistantJob,
  type AssistantKind,
  type AssistantPlan,
  type AssistantProfile,
  type ForkAssistantThreadInput,
  type HostInfo,
  type JobDispatch,
  type JobExecution,
  type JobStatus,
  type ProjectDirectory,
  type ProjectGroup,
  type ReferencedSessionRef,
  type RewindAssistantThreadInput,
  type SourceKind,
  type SubmitJobInput,
  type SwarmSubtaskPlan,
  type SwarmSubtaskState,
} from '@multiharness/protocol';

function harnessToSourceKind(harness: AssistantKind): SourceKind {
  switch (harness) {
    case 'codex':
      return 'codex_cli';
    case 'gemini':
      return 'gemini_cli';
    case 'deepseek':
      return 'dsh';
    case 'antigravity':
      return 'antigravity_cli';
  }
}
import type { ApprovalGate } from './approvalGate.js';
import type { SqliteStore } from '../store/sqliteStore.js';
import {
  checkAssistant,
  formatSwarmFallbackSummary,
  isProjectPath,
  planAssistant,
  synthesizeSwarmResults,
  type ProjectLiveSummary,
  type ReferencedSessionContext,
} from './assistant.js';
import type { AntigravityAssistantContext } from './antigravity/adapter.js';

interface CoordinatorDeps {
  hubHostId: string;
  store: SqliteStore;
  approvals: ApprovalGate;
  hosts: () => HostInfo[];
  publish: (job: AssistantJob) => void;
  publishAll?: (jobs: AssistantJob[]) => void;
  dispatch: (job: AssistantJob, queryOnly: boolean) => Promise<JobExecution | undefined>;
  dispatchExecution?: (dispatch: JobDispatch, queryOnly: boolean) => Promise<JobExecution | undefined>;
  plan?: typeof planAssistant;
  synthesize?: typeof synthesizeSwarmResults;
  resolveAntigravityContext?: (goal: string, history: string[]) => AntigravityAssistantContext;
  readNativeSessionContext?: (refs: ReferencedSessionRef[]) => Promise<ReferencedSessionContext[]>;
}

const executing = new Set<JobStatus>(['dispatching', 'running', 'reconnecting']);
const terminal = new Set<JobStatus>(['completed', 'denied', 'failed', 'interrupted']);
const subtaskTerminal = new Set<SwarmSubtaskState['status']>(['completed', 'failed', 'interrupted']);
const DEFAULT_APPROVAL_TTL_MS = 30 * 60_000;
const now = () => new Date().toISOString();

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalValue(entry);
    }
    return out;
  }
  return value;
}

function computePlanDigest(plan: AssistantPlan): string {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalValue(plan))).digest('hex');
}

// Only a user or the chosen computer can supply the project directory. Bind
// this before approval so reconnects always use the same host, mode and path.
const PROJECT_SCOPE_HEADER = '[MultiHarness 项目工作区约束]';

function applyProjectScopeToPrompt(
  prompt: string,
  group: ProjectGroup,
  member: ProjectDirectory,
): string {
  const effectiveAccess = member.accessMode ?? group.accessMode;
  const hasFocus = Boolean(member.focusPaths?.length);
  const hasExclude = Boolean(member.excludePaths?.length);
  if (!effectiveAccess && !hasFocus && !hasExclude) {
    return prompt;
  }
  if (prompt.startsWith(PROJECT_SCOPE_HEADER)) {
    return prompt;
  }
  const lines = [
    PROJECT_SCOPE_HEADER,
    `- 项目：${group.name}`,
    `- 工作根目录：${member.cwd}`,
    ...(effectiveAccess === 'readonly'
      ? ['- 文件权限：仅只读（严禁修改、创建或删除任何文件；工作区内纯只读检索命令将自动放行）']
      : effectiveAccess === 'approval_required'
        ? ['- 文件权限：修改文件或执行写入脚本前须经确认（请直接调用工具触发 ACP 审批中心拦截，无需在正文中停下来纯文本反问；工作区内纯只读检索将自动放行）']
        : effectiveAccess === 'workspace_write'
          ? ['- 文件权限：工作根目录内可自由读写与运行项目脚本（严禁越出工作根目录或删除原始数据）']
          : effectiveAccess === 'native_default'
            ? ['- 文件权限：沿用原端客户端权限（信任项目，可直接按原端习惯运行项目脚本与读写，仍禁止破坏性系统操作）']
            : []),
    ...(hasFocus ? [`- 优先搜索范围（缩小检索）：${member.focusPaths!.join(', ')}`] : []),
    ...(hasExclude
      ? [`- 排除遍历检索路径（请勿遍历扫描以下目录源码，但调用项目既有运行时/虚拟环境解释器如 .venv 不受限）：${member.excludePaths!.join(', ')}`]
      : []),
  ];
  return `${lines.join('\n')}\n\n${prompt}`;
}

function buildProjectSnapshots(
  groups: ProjectGroup[],
  attachedIds: string[],
  hosts: HostInfo[],
  store: SqliteStore,
): ProjectLiveSummary[] {
  if (!groups.length) return [];
  const attachedSet = new Set(attachedIds);
  const hostMap = new Map(hosts.map((h) => [h.hostId, h]));
  const sessions = store.listSessions();
  const pendingApprovals = store.listApprovals().filter((a) => a.state === 'pending');
  const bots = store.listBots();

  const summaries: ProjectLiveSummary[] = groups.map((g) => {
    const memberKeys = new Set(g.members.map((m) => directoryKey(m)));
    const matchingBot = bots.find((b) => b.members.some((m) => memberKeys.has(directoryKey(m))));
    const projectMemory = matchingBot?.memory?.trim().slice(0, 600) || undefined;
    return {
      id: g.id,
      name: g.name,
      attached: attachedSet.has(g.id),
      ...(g.isDefault ? { isDefault: true } : {}),
      ...(g.accessMode ? { accessMode: g.accessMode } : {}),
      ...(g.note ? { note: g.note } : {}),
      ...(projectMemory ? { projectMemory } : {}),
      directories: g.members.map((m) => {
        const key = directoryKey(m);
        const host = hostMap.get(m.hostId);
        const matchedSessions = sessions
          .filter((s) => directoryKey({ hostId: s.hostId, cwd: s.worktreePath || s.cwd }) === key)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const sessionIds = new Set(matchedSessions.map((s) => s.sessionId));
        const pendingCount = pendingApprovals.filter((a) => sessionIds.has(a.sessionId)).length;
        return {
          hostId: m.hostId,
          hostName: host?.name ?? m.hostId,
          online: Boolean(host?.online),
          cwd: m.cwd,
          ...(m.accessMode ? { accessMode: m.accessMode } : {}),
          ...(m.focusPaths?.length ? { focusPaths: m.focusPaths } : {}),
          ...(m.excludePaths?.length ? { excludePaths: m.excludePaths } : {}),
          pendingApprovals: pendingCount,
          recentSessions: matchedSessions.slice(0, 3).map((s) => ({
            title: s.title.slice(0, 80),
            harness: s.harness,
            status: s.status,
            native: Boolean(s.native),
            ...(s.externalSessionId ? { externalSessionId: s.externalSessionId } : {}),
            updatedAt: s.updatedAt,
          })),
        };
      }),
    };
  });

  return summaries.sort((a, b) => Number(b.attached) - Number(a.attached));
}

function bindPlan(
  job: AssistantJob,
  proposal: JobDispatch['plan'],
  target: HostInfo,
  projectGroups: ProjectGroup[] = [],
): JobDispatch['plan'] {
  if (proposal.kind === 'train-smoke') {
    if (job.mode === 'native') throw new Error('原生会话不能自动改派为后台训练任务。');
    return proposal;
  }
  const mode = job.mode === 'native' || job.mode === 'background'
    ? job.mode : proposal.mode ?? 'background';
  if (proposal.mode && proposal.mode !== mode) throw new Error('助理计划与指定的执行模式不一致，请重新提交。');
  const agent = target.harnesses.find(h => h.kind === proposal.harness && h.available);
  if (!agent || (mode === 'native' && !agent.acp)) throw new Error('所选设备不支持该 Agent 或执行模式。');
  if (mode === 'background') {
    const matchedGroupId = job.projectGroupId && projectGroups.some(g => g.id === job.projectGroupId)
      ? job.projectGroupId
      : proposal.projectGroupId;
    return { ...proposal, mode, ...(matchedGroupId ? { projectGroupId: matchedGroupId } : {}) };
  }

  let cwd = job.cwd;
  let resolvedGroup: ProjectGroup | undefined;
  let resolvedMember: ProjectDirectory | undefined;
  if (!cwd && job.projectGroupId) {
    const group = projectGroups.find(g => g.id === job.projectGroupId);
    const member = group?.members.find(m => m.hostId === target.hostId);
    if (!member) {
      throw new Error(
        `项目「${group?.name ?? job.projectGroupId}」尚未在 ${target.name} 上绑定工作目录，请先在「多端工作目录」中添加或手动指定路径。`,
      );
    }
    cwd = member.cwd;
    resolvedGroup = group;
    resolvedMember = member;
  }
  if (!cwd && proposal.projectGroupId) {
    const group = projectGroups.find(g => g.id === proposal.projectGroupId);
    const member = group?.members.find(m => m.hostId === target.hostId);
    if (member) {
      cwd = member.cwd;
      resolvedGroup = group;
      resolvedMember = member;
    }
  }
  if (!cwd && job.attachedProjectIds?.length) {
    for (const gid of job.attachedProjectIds) {
      const group = projectGroups.find(g => g.id === gid);
      const member = group?.members.find(m => m.hostId === target.hostId);
      if (member) {
        cwd = member.cwd;
        resolvedGroup = group;
        resolvedMember = member;
        break;
      }
    }
  }
  if (!cwd) {
    const defaultGroup = projectGroups.find(g => g.isDefault);
    const member = defaultGroup?.members.find(m => m.hostId === target.hostId);
    if (member) {
      cwd = member.cwd;
      resolvedGroup = defaultGroup;
      resolvedMember = member;
    }
  }
  let externalSessionId = proposal.externalSessionId;
  if (job.continueSession && job.continueSession.hostId === target.hostId && job.continueSession.harness === proposal.harness) {
    externalSessionId = job.continueSession.externalSessionId;
    if (!cwd && isProjectPath(job.continueSession.cwd, target.platform)) {
      cwd = job.continueSession.cwd;
    }
  }
  if (!cwd) cwd = target.nativeCwd;
  if (!isProjectPath(cwd, target.platform)) throw new Error('请为原生会话指定执行设备上的绝对项目路径。');
  if (!resolvedGroup && cwd) {
    for (const g of projectGroups) {
      const m = g.members.find(
        (mem) => mem.hostId === target.hostId && directoryKey(mem) === directoryKey({ hostId: target.hostId, cwd: cwd! }),
      );
      if (m) {
        resolvedGroup = g;
        resolvedMember = m;
        break;
      }
    }
  }
  const effectiveAccessMode = resolvedMember?.accessMode ?? resolvedGroup?.accessMode;
  const scopedPrompt =
    resolvedGroup && resolvedMember
      ? applyProjectScopeToPrompt(proposal.prompt, resolvedGroup, resolvedMember)
      : proposal.prompt;
  return {
    ...proposal,
    prompt: scopedPrompt,
    mode,
    cwd,
    ...(resolvedGroup ? { projectGroupId: resolvedGroup.id } : {}),
    ...(effectiveAccessMode ? { accessMode: effectiveAccessMode } : {}),
    ...(externalSessionId ? { externalSessionId } : {}),
  };
}

export class JobCoordinator {
  private readonly shutdown = new AbortController();
  private readonly pending = new Set<Promise<void>>();
  private readonly syncing = new Set<string>();
  private readonly finalizing = new Set<string>();
  private readonly subtaskIndex = new Map<string, { jobId: string; subtaskId: string }>();

  constructor(private readonly deps: CoordinatorDeps) {}

  private registerSubtasks(job: AssistantJob): void {
    if (!job.subtasks?.length) return;
    for (const sub of job.subtasks) {
      this.subtaskIndex.set(sub.executionId, { jobId: job.id, subtaskId: sub.subtaskId });
    }
  }

  private lookupSubtaskTarget(executionId: string): { jobId: string; subtaskId: string } | undefined {
    const indexed = this.subtaskIndex.get(executionId);
    if (indexed) return indexed;
    const match = executionId.match(/^(.+)_(s[1-9]\d?)$/);
    if (!match) return undefined;
    const [, jobId, subtaskId] = match;
    const parent = this.deps.store.getJob(jobId);
    if (parent?.subtasks?.some((s) => s.executionId === executionId && s.subtaskId === subtaskId)) {
      const target = { jobId, subtaskId };
      this.subtaskIndex.set(executionId, target);
      return target;
    }
    return undefined;
  }

  private assertStrictNoTraceAllowed(job: AssistantJob, target: HostInfo, plan: Extract<AssistantPlan, { kind: 'agent' }>): void {
    if (!job.strictNoTrace || plan.mode === 'native') return;
    const sourceKind = harnessToSourceKind(plan.harness);
    const cap = target.capabilities?.find((c) => c.sourceKind === sourceKind);
    const isolation = cap?.backgroundHistoryIsolation ?? 'unverified';
    if (isolation !== 'isolated_verified') {
      throw new Error(
        `已开启严格无痕模式，但 ${target.name}/${sourceKind} 的后台隔离等级为 ${isolation}，缺少 isolated_verified 证据，已阻断执行。`,
      );
    }
  }

  recover(): void {
    for (const job of this.deps.store.listJobs()) {
      this.registerSubtasks(job);
      if (job.status === 'planning' || job.status === 'awaiting_approval') {
        const approval = job.approvalId ? this.deps.store.getApproval(job.approvalId) : null;
        if (approval && approval.state === 'pending') {
          this.deps.store.upsertApproval({ ...approval, state: 'expired', resolvedAt: now() });
        }
        if (approval?.state === 'denied') {
          this.update(job, 'denied', '任务已拒绝，不可继续执行。');
        } else {
          this.fail(job, '主控已重启，原计划中断，请重新提交。', 'interrupted');
        }
      } else if (executing.has(job.status)) {
        if (job.plan?.kind === 'swarm' && job.subtasks?.length) {
          this.update(job, 'reconnecting', '主控已重启，核对蜂群子任务执行记录。');
          for (const sub of job.subtasks) {
            if (!subtaskTerminal.has(sub.status) && sub.plan.hostId === this.deps.hubHostId) {
              this.syncSubtask(job, sub, true);
            }
          }
          if (job.subtasks.every((s) => subtaskTerminal.has(s.status))) {
            void this.finalizeSwarm(job.id);
          }
        } else {
          this.update(job, 'reconnecting', '主控已重启，核对执行记录。');
          if (job.plan && job.plan.kind !== 'reply' && job.plan.kind !== 'swarm' && job.plan.hostId === this.deps.hubHostId) {
            this.sync(job, true);
          }
        }
      }
    }
  }

  submit(input: SubmitJobInput): AssistantJob {
    const { assistant, requestId, threadId, model, thinking, mode = 'auto' } = input;
    const strictNoTrace = Boolean(input.strictNoTrace);
    const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    const profileId = typeof input.profileId === 'string' && input.profileId.trim()
      ? input.profileId.trim()
      : DEFAULT_ASSISTANT_PROFILE_ID;
    if (profileId.length > 120 || /[\x00-\x1f]/.test(profileId)) {
      throw new Error('无效的助理配置 ID。');
    }
    if (!this.deps.store.getAssistantProfile(profileId)) {
      throw new Error('所选助理不存在。');
    }
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId) ||
        !goal || goal.length > 16000 || !['codex', 'deepseek', 'gemini', 'antigravity'].includes(assistant)) {
      throw new Error('请提供有效的请求 ID、助理和任务内容。');
    }
    if (!['auto', 'native', 'background'].includes(mode)) throw new Error('无效的执行模式。');
    if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.length > 4096 ||
        /[\x00-\x1f]/.test(input.cwd))) throw new Error('无效的执行目录。');
    if (input.projectGroupId !== undefined && (typeof input.projectGroupId !== 'string' ||
        input.projectGroupId.length > 120 || /[\x00-\x1f]/.test(input.projectGroupId))) {
      throw new Error('无效的多端工作目录 ID。');
    }
    let attachedList: string[] | undefined;
    if (input.attachedProjectIds !== undefined) {
      if (!Array.isArray(input.attachedProjectIds) || input.attachedProjectIds.length > 8) {
        throw new Error('单个会话最多可引入 8 个项目。');
      }
      const seen = new Set<string>();
      const normalized: string[] = [];
      for (const rawId of input.attachedProjectIds) {
        if (typeof rawId !== 'string' || rawId.length > 120 || /[\x00-\x1f]/.test(rawId)) {
          throw new Error('引入的项目 ID 无效。');
        }
        const trimmed = rawId.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          normalized.push(trimmed);
        }
      }
      attachedList = normalized.length ? normalized : undefined;
    }
    const normalizeSessionRef = (raw: unknown): ReferencedSessionRef => {
      if (!raw || typeof raw !== 'object') throw new Error('引用的会话信息无效。');
      const r = raw as Record<string, unknown>;
      if (
        typeof r.hostId !== 'string' || !r.hostId.trim() || r.hostId.length > 120 ||
        typeof r.cwd !== 'string' || !r.cwd.trim() || r.cwd.length > 4096 ||
        typeof r.externalSessionId !== 'string' || !r.externalSessionId.trim() || r.externalSessionId.length > 200 ||
        !['codex', 'gemini', 'deepseek', 'antigravity'].includes(String(r.harness))
      ) {
        throw new Error('引用的会话参数无效。');
      }
      return {
        hostId: r.hostId.trim(),
        harness: r.harness as AssistantKind,
        cwd: r.cwd.trim(),
        externalSessionId: r.externalSessionId.trim(),
        ...(typeof r.title === 'string' && r.title.trim() ? { title: r.title.trim().slice(0, 120) } : {}),
      };
    };
    let referencedSessions: ReferencedSessionRef[] | undefined;
    if (input.referencedSessions !== undefined) {
      if (!Array.isArray(input.referencedSessions) || input.referencedSessions.length > 6) {
        throw new Error('单个任务最多可引用 6 个已有会话。');
      }
      referencedSessions = input.referencedSessions.length
        ? input.referencedSessions.map(normalizeSessionRef)
        : undefined;
    }
    const continueSession = input.continueSession !== undefined
      ? normalizeSessionRef(input.continueSession)
      : undefined;
    const cwd = input.cwd?.trim() || undefined;
    let projectGroupId = input.projectGroupId?.trim() || undefined;
    if (projectGroupId && attachedList && !attachedList.includes(projectGroupId)) {
      attachedList = [projectGroupId, ...attachedList].slice(0, 8);
    } else if (projectGroupId && !attachedList) {
      attachedList = [projectGroupId];
    } else if (!projectGroupId && attachedList?.length === 1) {
      projectGroupId = attachedList[0];
    }
    if (mode === 'background' && cwd) throw new Error('后台任务使用独立临时目录。');
    const id = 'job_' + requestId;
    const existing = this.deps.store.getJob(id);
    if (existing) {
      if (existing.goal !== goal || existing.assistant !== assistant || existing.threadId !== (threadId ?? id) ||
          (existing.profileId ?? DEFAULT_ASSISTANT_PROFILE_ID) !== profileId ||
          existing.model !== model || existing.thinking !== thinking ||
          (existing.mode ?? 'auto') !== mode || Boolean(existing.strictNoTrace) !== strictNoTrace ||
          existing.cwd !== cwd || existing.projectGroupId !== projectGroupId ||
          !isDeepStrictEqual(existing.attachedProjectIds ?? [], attachedList ?? [])) {
        throw new Error('请求 ID 已用于另一条消息。');
      }
      return existing;
    }
    if (threadId !== undefined && (typeof threadId !== 'string' || this.deps.store.getJob(threadId)?.threadId !== threadId)) {
      throw new Error('未找到指定对话。');
    }
    const hosts = this.deps.hosts();
    checkAssistant(input, hosts, this.deps.hubHostId);
    const history = threadId ? this.deps.store.listJobs(threadId).reverse().map(previous =>
      JSON.stringify({ goal: previous.goal, status: previous.status, summary: previous.summary?.slice(0, 2000) })
    ) : [];
    const job: AssistantJob = {
      id, requestId, goal, assistant, profileId, model, thinking, mode, cwd, threadId: threadId ?? id, status: 'planning',
      ...(projectGroupId ? { projectGroupId } : {}),
      ...(attachedList ? { attachedProjectIds: attachedList } : {}),
      ...(referencedSessions ? { referencedSessions } : {}),
      ...(continueSession ? { continueSession } : {}),
      ...(strictNoTrace ? { strictNoTrace: true } : {}),
      logs: [], createdAt: now(), updatedAt: now(),
    };
    this.update(job, 'planning', '助理正在分析请求和可用设备。');
    this.track(this.prepare(job, hosts, history).catch(error => {
      if (this.shutdown.signal.aborted) {
        this.fail(job, '主控已停止，任务中断。', 'interrupted');
      } else {
        const approval = job.approvalId ? this.deps.store.getApproval(job.approvalId) : null;
        if (approval?.state === 'expired') {
          this.fail(job, '审批已过期，原计划中断，请重新提交。', 'interrupted');
        } else {
          this.fail(job, error instanceof Error ? error.message : String(error));
        }
      }
    }));
    return job;
  }

  forkThread(input: ForkAssistantThreadInput): { threadId: string; jobs: AssistantJob[]; newJob?: AssistantJob } {
    const all = this.deps.store.listThreadJobsChronological(input.sourceThreadId);
    if (!all.length) throw new Error('未找到源对话。');

    let prefix = all;
    if (input.beforeJobId) {
      const idx = all.findIndex((j) => j.id === input.beforeJobId);
      if (idx < 0) throw new Error('未找到指定的分支起点消息。');
      prefix = all.slice(0, idx);
    } else if (input.upToJobId) {
      const idx = all.findIndex((j) => j.id === input.upToJobId);
      if (idx < 0) throw new Error('未找到指定的分支终点消息。');
      prefix = all.slice(0, idx + 1);
    }

    if (prefix.some((j) => !terminal.has(j.status))) {
      throw new Error('所选分支点包含尚未结束的任务，请等待完成后再分支。');
    }

    const branchLabel = input.branchLabel?.trim() || '分支';
    if (branchLabel.length > 60) throw new Error('分支标签不能超过 60 个字符。');
    const anchorJob = prefix.at(-1) ?? all[0];
    const forkedProfileId = input.profileId ?? anchorJob.profileId ?? DEFAULT_ASSISTANT_PROFILE_ID;
    const forkedFromJobId = input.beforeJobId ?? input.upToJobId ?? prefix.at(-1)?.id;
    const goal = input.goal?.trim();

    if (prefix.length === 0) {
      if (!goal) throw new Error('分支起点前没有历史消息，请提供新的提问内容。');
      const created = this.submit({
        requestId: input.requestId || `br_${crypto.randomUUID().slice(0, 10)}`,
        profileId: forkedProfileId,
        goal,
        assistant: input.assistant ?? anchorJob.assistant,
        model: input.model,
        thinking: input.thinking,
        mode: input.mode ?? 'auto',
        strictNoTrace: input.strictNoTrace,
        cwd: input.cwd,
        projectGroupId: input.projectGroupId,
        attachedProjectIds: input.attachedProjectIds,
      });
      const tagged: AssistantJob = {
        ...created,
        parentThreadId: input.sourceThreadId,
        forkedFromJobId,
        branchLabel,
      };
      this.deps.store.saveJob(tagged);
      this.deps.publishAll?.(this.deps.store.listJobs());
      return {
        threadId: tagged.threadId,
        jobs: this.deps.store.listThreadJobsChronological(tagged.threadId),
        newJob: tagged,
      };
    }

    const newThreadId = `job_br_${crypto.randomUUID().slice(0, 10)}`;
    for (const orig of prefix) {
      const cloned: AssistantJob = {
        ...orig,
        id: `job_b_${crypto.randomUUID().slice(0, 10)}`,
        threadId: newThreadId,
        parentThreadId: input.sourceThreadId,
        forkedFromJobId,
        branchLabel,
        approvalId: undefined,
      };
      this.deps.store.saveJob(cloned);
    }

    let newJob: AssistantJob | undefined;
    if (goal) {
      const submitted = this.submit({
        requestId: input.requestId || `br_${crypto.randomUUID().slice(0, 10)}`,
        threadId: newThreadId,
        profileId: forkedProfileId,
        goal,
        assistant: input.assistant ?? anchorJob.assistant,
        model: input.model,
        thinking: input.thinking,
        mode: input.mode ?? 'auto',
        strictNoTrace: input.strictNoTrace,
        cwd: input.cwd,
        projectGroupId: input.projectGroupId,
        attachedProjectIds: input.attachedProjectIds,
      });
      newJob = {
        ...submitted,
        parentThreadId: input.sourceThreadId,
        forkedFromJobId,
        branchLabel,
      };
      this.deps.store.saveJob(newJob);
    }

    this.deps.publishAll?.(this.deps.store.listJobs());
    return {
      threadId: newThreadId,
      jobs: this.deps.store.listThreadJobsChronological(newThreadId),
      ...(newJob ? { newJob } : {}),
    };
  }

  rewindThread(input: RewindAssistantThreadInput): { threadId: string; removedCount: number; jobs: AssistantJob[] } {
    const all = this.deps.store.listThreadJobsChronological(input.threadId);
    if (!all.length) throw new Error('未找到指定对话。');

    let cutIndex: number;
    if (input.beforeJobId) {
      cutIndex = all.findIndex((j) => j.id === input.beforeJobId);
      if (cutIndex < 0) throw new Error('未找到指定的回退起点消息。');
    } else if (input.upToJobId) {
      const idx = all.findIndex((j) => j.id === input.upToJobId);
      if (idx < 0) throw new Error('未找到指定的回退目标消息。');
      cutIndex = idx + 1;
    } else {
      cutIndex = all.length - 1;
    }

    const removed = all.slice(cutIndex);
    if (!removed.length) {
      return { threadId: input.threadId, removedCount: 0, jobs: all };
    }
    if (removed.some((j) => !terminal.has(j.status))) {
      throw new Error('无法回退仍在执行或等待审批的任务，请先处理后再试。');
    }

    this.deps.store.deleteJobsByIds(removed.map((j) => j.id));
    this.deps.publishAll?.(this.deps.store.listJobs());
    return {
      threadId: input.threadId,
      removedCount: removed.length,
      jobs: this.deps.store.listThreadJobsChronological(input.threadId),
    };
  }

  private async prepare(job: AssistantJob, hosts: HostInfo[], history: string[]): Promise<void> {
    const signal = this.shutdown.signal;
    const profileId = job.profileId ?? DEFAULT_ASSISTANT_PROFILE_ID;
    const profile = this.deps.store.getAssistantProfile(profileId);
    const projectGroups = this.deps.store.listProjectGroups();
    const assistantMemory = this.deps.store.getAssistantMemory('global');
    const profileMemory = profile && profile.id !== DEFAULT_ASSISTANT_PROFILE_ID
      ? this.deps.store.getAssistantMemory(profile.id)
      : undefined;
    const attachedIds = job.attachedProjectIds ?? (job.projectGroupId ? [job.projectGroupId] : []);
    const projectSnapshots = buildProjectSnapshots(projectGroups, attachedIds, hosts, this.deps.store);
    const antigravityContext = this.deps.resolveAntigravityContext?.(job.goal, history);
    const referencedSessionContexts =
      job.referencedSessions?.length && this.deps.readNativeSessionContext
        ? await this.deps.readNativeSessionContext(job.referencedSessions).catch(() => [])
        : undefined;
    const proposal = await (this.deps.plan ?? planAssistant)({
      goal: job.goal, assistant: job.assistant, mode: job.mode, hosts, history, signal,
      model: job.model, thinking: job.thinking, projectGroups,
      assistantMemory,
      ...(profile ? { profile } : {}),
      ...(profileMemory ? { profileMemory } : {}),
      attachedProjectIds: attachedIds, projectSnapshots,
      ...(referencedSessionContexts?.length ? { referencedSessionContexts } : {}),
      ...(job.continueSession ? { continueSession: job.continueSession } : {}),
      ...(antigravityContext ? { antigravityContext } : {}),
    });
    signal.throwIfAborted();
    if (proposal.kind === 'reply') {
      job.plan = proposal;
      job.summary = proposal.message;
      this.update(job, 'completed', '助理已回复。');
      return;
    }

    const profileTag = profile && !profile.isDefault ? `[${profile.name}] ` : '';

    if (proposal.kind === 'swarm') {
      const boundSubtasks: SwarmSubtaskPlan[] = [];
      const hostNameById = new Map<string, string>();
      let hasNative = false;
      for (const st of proposal.subtasks) {
        const target = this.deps.hosts().find((h) => h.hostId === st.hostId && h.online);
        if (!target) {
          throw new Error(`蜂群子任务「${st.label}」的目标设备当前不在线。`);
        }
        hostNameById.set(target.hostId, target.name);
        const bound = bindPlan(
          job,
          {
            kind: 'agent',
            hostId: st.hostId,
            harness: st.harness,
            prompt: st.prompt,
            message: st.label,
            ...(st.mode ? { mode: st.mode } : {}),
            ...(st.projectGroupId ? { projectGroupId: st.projectGroupId } : {}),
            ...(st.externalSessionId ? { externalSessionId: st.externalSessionId } : {}),
          },
          target,
          projectGroups,
        );
        if (bound.kind !== 'agent') throw new Error('蜂群子任务类型无效。');
        this.assertStrictNoTraceAllowed(job, target, bound);
        if (bound.mode === 'native') hasNative = true;
        boundSubtasks.push({
          subtaskId: st.subtaskId,
          label: st.label,
          hostId: bound.hostId,
          harness: bound.harness,
          prompt: bound.prompt,
          mode: bound.mode,
          ...(bound.cwd ? { cwd: bound.cwd } : {}),
          ...(bound.projectGroupId ? { projectGroupId: bound.projectGroupId } : {}),
          ...(bound.externalSessionId ? { externalSessionId: bound.externalSessionId } : {}),
          ...(bound.accessMode ? { accessMode: bound.accessMode } : {}),
        });
      }
      const boundPlan: Extract<AssistantPlan, { kind: 'swarm' }> = {
        kind: 'swarm',
        message: proposal.message,
        subtasks: boundSubtasks,
        ...(proposal.synthesize !== undefined ? { synthesize: proposal.synthesize } : {}),
      };
      job.plan = boundPlan;
      const planDigest = computePlanDigest(boundPlan);
      const expiresAt = new Date(Date.now() + DEFAULT_APPROVAL_TTL_MS).toISOString();
      const uniqueHostNames = [...new Set(boundSubtasks.map((s) => hostNameById.get(s.hostId) ?? s.hostId))];
      const descriptionLines = boundSubtasks.map((s, idx) => {
        const hName = hostNameById.get(s.hostId) ?? s.hostId;
        return `${idx + 1}. [${s.label}] ${s.harness} (${s.mode === 'native' ? '原生' : '后台只读'}) @ ${hName}: ${s.prompt.slice(0, 220)}`;
      });
      const { approval, promise } = this.deps.approvals.request({
        sessionId: job.id,
        address: { hostId: this.deps.hubHostId, harness: job.assistant, sessionId: job.id },
        title: `${profileTag}蜂群派发 ${boundSubtasks.length} 个子任务 → ${uniqueHostNames.join(' / ')}`,
        description: `${proposal.message}\n${descriptionLines.join('\n')}`,
        commandOrAction: `swarm (${boundSubtasks.length} subagents) · ${boundSubtasks.map((s) => `${s.label}@${hostNameById.get(s.hostId) ?? s.hostId}`).join(' | ')}`,
        risk: hasNative ? 'high' : 'low',
        planDigest,
        expiresAt,
        scopeKind: hasNative ? 'write' : 'readonly_plan',
        boundMeta: {
          jobId: job.id,
          profileId: profile?.id ?? DEFAULT_ASSISTANT_PROFILE_ID,
          profileName: profile?.name ?? '通用助理',
          subtaskCount: String(boundSubtasks.length),
          hosts: uniqueHostNames.join(', '),
        },
        signal,
      });
      job.approvalId = approval.id;
      this.update(job, 'awaiting_approval', `等待确认 · 蜂群 ${boundSubtasks.length} 个子任务 → ${uniqueHostNames.join(' / ')}`);
      const { decision } = await promise;
      if (decision === 'deny') {
        this.update(job, 'denied', '已拒绝蜂群派工。');
        return;
      }
      signal.throwIfAborted();
      this.deps.approvals.verifyValidApproval(approval.id, planDigest);
      const createdAt = now();
      const initializedSubtasks: SwarmSubtaskState[] = boundSubtasks.map((st) => ({
        subtaskId: st.subtaskId,
        executionId: `${job.id}_${st.subtaskId}`,
        label: st.label,
        plan: {
          kind: 'agent',
          hostId: st.hostId,
          harness: st.harness,
          prompt: st.prompt,
          message: st.label,
          ...(st.mode ? { mode: st.mode } : {}),
          ...(st.cwd ? { cwd: st.cwd } : {}),
          ...(st.projectGroupId ? { projectGroupId: st.projectGroupId } : {}),
          ...(st.externalSessionId ? { externalSessionId: st.externalSessionId } : {}),
          ...(st.accessMode ? { accessMode: st.accessMode } : {}),
        },
        status: 'dispatching',
        updatedAt: createdAt,
      }));
      const transitioned = this.deps.store.withTransaction(() => {
        const current = this.deps.store.getJob(job.id);
        if (current && terminal.has(current.status)) {
          return false;
        }
        job.subtasks = initializedSubtasks;
        this.persistUpdate(job, 'dispatching', `已批准，正在并行派发 ${initializedSubtasks.length} 个子任务。`);
        return true;
      });
      if (!transitioned) return;
      this.registerSubtasks(job);
      this.deps.publish(job);
      for (const sub of initializedSubtasks) {
        this.syncSubtask(job, sub, false);
      }
      return;
    }

    const target = this.deps.hosts().find(host => host.hostId === proposal.hostId && host.online);
    if (!target) throw new Error('目标设备当前不在线。');
    const plan = bindPlan(job, proposal, target, projectGroups);
    if (plan.kind === 'agent') {
      this.assertStrictNoTraceAllowed(job, target, plan);
    }
    job.plan = plan;
    const planDigest = computePlanDigest(plan);
    const expiresAt = new Date(Date.now() + DEFAULT_APPROVAL_TTL_MS).toISOString();
    const native = plan.kind === 'agent' && plan.mode === 'native';
    const action = plan.kind === 'train-smoke'
      ? 'train-smoke · CPU 训练 1 轮'
      : native ? plan.harness + ' · 原生会话（ACP） · ' + plan.cwd : plan.harness + ' · 后台只读任务';
    const { approval, promise } = this.deps.approvals.request({
      sessionId: job.id,
      address: { hostId: this.deps.hubHostId, harness: job.assistant, sessionId: job.id },
      title: `${profileTag}派发至 ${target.name}`,
      description: plan.kind === 'agent' ? plan.prompt : plan.message,
      commandOrAction: action + ' @ ' + target.name + ' (' + target.hostId + ')',
      risk: native ? 'high' : 'low',
      planDigest,
      expiresAt,
      scopeKind: native ? 'write' : 'readonly_plan',
      boundMeta: {
        jobId: job.id,
        hostId: plan.hostId,
        profileId: profile?.id ?? DEFAULT_ASSISTANT_PROFILE_ID,
        profileName: profile?.name ?? '通用助理',
      },
      signal,
    });
    job.approvalId = approval.id;
    this.update(job, 'awaiting_approval', '等待确认 · ' + action + ' → ' + target.name);
    const { decision } = await promise;
    if (decision === 'deny') {
      this.update(job, 'denied', '已拒绝派工。');
      return;
    }
    signal.throwIfAborted();
    this.deps.approvals.verifyValidApproval(approval.id, planDigest);
    const transitioned = this.deps.store.withTransaction(() => {
      const current = this.deps.store.getJob(job.id);
      if (current && terminal.has(current.status)) {
        return false;
      }
      this.persistUpdate(job, 'dispatching', '已批准，正在派发至 ' + target.name + '。');
      return true;
    });
    if (!transitioned) return;
    this.deps.publish(job);
    this.sync(job, false);
  }

  private track(task: Promise<void>): void {
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }

  hostChanged(hostId: string, online: boolean): void {
    for (const job of this.deps.store.inFlightJobs()) {
      if (!executing.has(job.status) || !job.plan || job.plan.kind === 'reply') continue;
      if (job.plan.kind === 'swarm' && job.subtasks?.length) {
        this.registerSubtasks(job);
        const affected = job.subtasks.filter((s) => !subtaskTerminal.has(s.status) && s.plan.hostId === hostId);
        if (!affected.length) continue;
        if (!online) {
          let changed = false;
          const ts = now();
          for (const sub of affected) {
            if (sub.status !== 'reconnecting') {
              sub.status = 'reconnecting';
              sub.updatedAt = ts;
              changed = true;
            }
          }
          if (changed) {
            job.updatedAt = ts;
            job.logs.push({ at: ts, message: `子任务设备 ${hostId} 离线，等待恢复连接。` });
            this.deps.store.saveJob(job);
            this.deps.publish(job);
          }
        } else {
          for (const sub of affected) {
            if (sub.status === 'reconnecting') {
              this.syncSubtask(job, sub, true);
            }
          }
        }
        continue;
      }
      if (job.plan.kind === 'swarm' || job.plan.hostId !== hostId) continue;
      if (!online && job.status !== 'reconnecting') {
        this.update(job, 'reconnecting', '执行设备离线，等待恢复连接。');
      } else if (online && job.status === 'reconnecting') {
        this.sync(job, true);
      }
    }
  }

  private syncSubtask(job: AssistantJob, sub: SwarmSubtaskState, queryOnly: boolean): void {
    if (this.syncing.has(sub.executionId) || this.shutdown.signal.aborted) return;
    if (!this.deps.dispatchExecution) {
      this.markSubtaskError(job.id, sub.subtaskId, 'failed', '当前主控未启用蜂群子任务派发器。');
      return;
    }
    this.syncing.add(sub.executionId);
    const request = this.deps.dispatchExecution({ id: sub.executionId, plan: sub.plan }, queryOnly).then((execution) => {
      if (execution) {
        this.accept(execution.plan.hostId, execution);
      } else {
        this.markSubtaskError(job.id, sub.subtaskId, 'interrupted', '执行端没有该子任务的启动记录。');
      }
    }).catch((error) => {
      if (error instanceof RejectedDispatch) {
        this.markSubtaskError(job.id, sub.subtaskId, 'failed', error.message);
      } else {
        this.markSubtaskReconnecting(job.id, sub.subtaskId);
      }
    }).finally(() => this.syncing.delete(sub.executionId));
    this.track(request);
  }

  private markSubtaskReconnecting(jobId: string, subtaskId: string): void {
    let published: AssistantJob | undefined;
    this.deps.store.withTransaction(() => {
      const job = this.deps.store.getJob(jobId);
      if (!job || terminal.has(job.status) || !job.subtasks) return;
      const sub = job.subtasks.find((s) => s.subtaskId === subtaskId);
      if (!sub || subtaskTerminal.has(sub.status) || sub.status === 'reconnecting') return;
      sub.status = 'reconnecting';
      sub.updatedAt = now();
      job.updatedAt = sub.updatedAt;
      job.logs.push({ at: sub.updatedAt, message: `子任务「${sub.label}」等待设备重连确认。` });
      this.deps.store.saveJob(job);
      published = job;
    });
    if (published) this.deps.publish(published);
  }

  private markSubtaskError(
    jobId: string,
    subtaskId: string,
    status: 'failed' | 'interrupted',
    message: string,
  ): void {
    let published: AssistantJob | undefined;
    let allDone = false;
    this.deps.store.withTransaction(() => {
      const job = this.deps.store.getJob(jobId);
      if (!job || terminal.has(job.status) || !job.subtasks) return;
      const sub = job.subtasks.find((s) => s.subtaskId === subtaskId);
      if (!sub || subtaskTerminal.has(sub.status)) return;
      sub.status = status;
      sub.error = message.slice(0, 2000);
      sub.updatedAt = now();
      job.updatedAt = sub.updatedAt;
      job.logs.push({ at: sub.updatedAt, message: `子任务「${sub.label}」${status === 'interrupted' ? '中断' : '失败'}：${sub.error}` });
      this.deps.store.saveJob(job);
      published = job;
      allDone = job.subtasks.every((s) => subtaskTerminal.has(s.status));
    });
    if (published) this.deps.publish(published);
    if (allDone) this.track(this.finalizeSwarm(jobId));
  }

  private sync(job: AssistantJob, queryOnly: boolean): void {
    if (this.syncing.has(job.id) || this.shutdown.signal.aborted) return;
    this.syncing.add(job.id);
    const request = this.deps.dispatch(job, queryOnly).then(execution => {
      if (execution) {
        this.accept(execution.plan.hostId, execution);
      } else {
        const current = this.deps.store.getJob(job.id);
        if (current && executing.has(current.status)) {
          this.fail(current, '执行端没有该任务的启动记录，请确认后重新提交。', 'interrupted');
        }
      }
    }).catch(error => {
      const current = this.deps.store.getJob(job.id);
      if (!current || !executing.has(current.status)) return;
      if (error instanceof RejectedDispatch) {
        this.fail(current, error.message);
      } else if (current.status !== 'reconnecting') {
        this.update(current, 'reconnecting', '等待执行设备重新连接并确认任务状态。');
      }
    }).finally(() => this.syncing.delete(job.id));
    this.track(request);
  }

  private acceptSubtask(target: { jobId: string; subtaskId: string }, hostId: string, execution: JobExecution): void {
    let publishedJob: AssistantJob | undefined;
    let allDone = false;
    this.deps.store.withTransaction(() => {
      const job = this.deps.store.getJob(target.jobId);
      if (!job || terminal.has(job.status) || !executing.has(job.status) || job.plan?.kind !== 'swarm' || !job.subtasks) {
        return;
      }
      const sub = job.subtasks.find((s) => s.subtaskId === target.subtaskId);
      if (!sub || subtaskTerminal.has(sub.status) || sub.plan.hostId !== hostId ||
          !isDeepStrictEqual(sub.plan, execution.plan)) {
        return;
      }
      if (job.approvalId) {
        const approval = this.deps.store.getApproval(job.approvalId);
        if (!approval || approval.state !== 'approved' ||
            (approval.planDigest && approval.planDigest !== computePlanDigest(job.plan))) {
          return;
        }
      }
      const ts = now();
      if (execution.status === 'running') {
        if (sub.status === 'running') return;
        sub.status = 'running';
        sub.updatedAt = ts;
        if (job.status !== 'running') {
          job.status = 'running';
        }
        job.updatedAt = ts;
        job.logs.push({ at: ts, message: `子任务「${sub.label}」已在目标设备启动。` });
        this.deps.store.saveJob(job);
        publishedJob = job;
        return;
      }
      if (execution.status === 'interrupted' || execution.status === 'failed') {
        sub.status = execution.status;
        sub.error = (execution.error || '子任务执行失败。').slice(0, 2000);
        sub.updatedAt = ts;
        job.updatedAt = ts;
        job.logs.push({ at: ts, message: `子任务「${sub.label}」${execution.status === 'interrupted' ? '中断' : '失败'}：${sub.error}` });
        this.deps.store.saveJob(job);
        publishedJob = job;
        allDone = job.subtasks.every((s) => subtaskTerminal.has(s.status));
        return;
      }
      const result = execution.result;
      if (execution.status !== 'completed' || !result || result.hostId !== hostId ||
          result.exitCode !== 0 || !Number.isFinite(result.elapsedMs) ||
          !this.validResult(sub.executionId, sub.plan, result)) {
        sub.status = 'failed';
        sub.error = '执行端返回的子任务结果与计划不匹配。';
        sub.updatedAt = ts;
        job.updatedAt = ts;
        job.logs.push({ at: ts, message: `子任务「${sub.label}」失败：${sub.error}` });
        this.deps.store.saveJob(job);
        publishedJob = job;
        allDone = job.subtasks.every((s) => subtaskTerminal.has(s.status));
        return;
      }
      sub.status = 'completed';
      sub.result = result;
      sub.updatedAt = ts;
      job.updatedAt = ts;
      job.logs.push({ at: ts, message: `子任务「${sub.label}」已完成（${result.hostName}）。` });
      this.deps.store.saveJob(job);
      publishedJob = job;
      allDone = job.subtasks.every((s) => subtaskTerminal.has(s.status));
    });
    if (publishedJob) this.deps.publish(publishedJob);
    if (allDone) this.track(this.finalizeSwarm(target.jobId));
  }

  private async finalizeSwarm(jobId: string): Promise<void> {
    if (this.finalizing.has(jobId) || this.shutdown.signal.aborted) return;
    this.finalizing.add(jobId);
    try {
      const initial = this.deps.store.getJob(jobId);
      if (!initial || terminal.has(initial.status) || initial.plan?.kind !== 'swarm' || !initial.subtasks?.length) {
        return;
      }
      if (!initial.subtasks.every((s) => subtaskTerminal.has(s.status))) {
        return;
      }
      const succeeded = initial.subtasks.filter((s) => s.status === 'completed');
      if (succeeded.length === 0) {
        const allInterrupted = initial.subtasks.every((s) => s.status === 'interrupted');
        const combinedError = initial.subtasks
          .map((s) => `[${s.label}] ${s.error || '未完成'}`)
          .join('；');
        this.fail(initial, `蜂群子任务全部失败：${combinedError}`, allInterrupted ? 'interrupted' : 'failed');
        return;
      }
      const profile = this.deps.store.getAssistantProfile(initial.profileId ?? DEFAULT_ASSISTANT_PROFILE_ID);
      const shouldSynth = initial.plan.synthesize !== false && (Boolean(this.deps.synthesize) || !this.deps.plan);
      const summary = shouldSynth
        ? await (this.deps.synthesize ?? synthesizeSwarmResults)({
            goal: initial.goal,
            assistant: initial.assistant,
            model: initial.model,
            thinking: initial.thinking,
            profile,
            subtasks: initial.subtasks,
            signal: this.shutdown.signal,
          }).catch(() => formatSwarmFallbackSummary(initial.goal, initial.subtasks!))
        : formatSwarmFallbackSummary(initial.goal, initial.subtasks);
      let published: AssistantJob | undefined;
      this.deps.store.withTransaction(() => {
        const latest = this.deps.store.getJob(jobId);
        if (!latest || terminal.has(latest.status) || !latest.subtasks) return;
        const maxElapsed = Math.max(0, ...latest.subtasks.map((s) => s.result?.elapsedMs ?? 0));
        latest.summary = summary;
        latest.result = {
          hostId: this.deps.hubHostId,
          hostName: '蜂群汇总',
          platform: process.platform,
          elapsedMs: maxElapsed,
          exitCode: 0,
          output: summary,
        };
        this.persistUpdate(latest, 'completed', `蜂群汇总完成（成功 ${succeeded.length}/${latest.subtasks.length}）。`);
        published = latest;
      });
      if (published) this.deps.publish(published);
    } finally {
      this.finalizing.delete(jobId);
    }
  }

  accept(hostId: string, execution: JobExecution): void {
    const subtaskTarget = this.lookupSubtaskTarget(execution.id);
    if (subtaskTarget) {
      this.acceptSubtask(subtaskTarget, hostId, execution);
      return;
    }
    let publishedJob: AssistantJob | undefined;
    this.deps.store.withTransaction(() => {
      const job = this.deps.store.getJob(execution.id);
      if (!job || terminal.has(job.status) || !executing.has(job.status) || !job.plan ||
          job.plan.kind === 'reply' || job.plan.kind === 'swarm' ||
          job.plan.hostId !== hostId || !isDeepStrictEqual(job.plan, execution.plan)) {
        return;
      }
      if (job.approvalId) {
        const approval = this.deps.store.getApproval(job.approvalId);
        if (!approval || approval.state !== 'approved' ||
            (approval.planDigest && approval.planDigest !== computePlanDigest(job.plan))) {
          return;
        }
      }

      if (execution.status === 'running') {
        if (job.status !== 'running') {
          this.persistUpdate(job, 'running', '执行设备已启动任务。');
          publishedJob = job;
        }
        return;
      }
      if (execution.status === 'interrupted' || execution.status === 'failed') {
        job.error = (execution.error || '任务执行失败。').slice(0, 2000);
        this.persistUpdate(job, execution.status, job.error);
        publishedJob = job;
        return;
      }

      const result = execution.result;
      if (execution.status !== 'completed' || !result || result.hostId !== hostId ||
          result.exitCode !== 0 || !Number.isFinite(result.elapsedMs) ||
          !this.validResult(job.id, execution.plan, result)) {
        job.error = '执行端返回的结果与任务不匹配。';
        this.persistUpdate(job, 'failed', job.error);
        publishedJob = job;
        return;
      }
      job.result = result;
      job.summary = execution.plan.kind === 'train-smoke'
        ? `${result.hostName} 已完成 1 轮 CPU 训练。均方误差从 ${result.lossBefore} 变为 ${result.lossAfter}，耗时 ${result.elapsedMs} ms。`
        : result.output;
      this.persistUpdate(job, 'completed', result.hostName + ' 已返回执行结果。');
      publishedJob = job;
    });
    if (publishedJob) this.deps.publish(publishedJob);
  }

  private validResult(jobId: string, plan: AssistantPlan, result: NonNullable<JobExecution['result']>): boolean {
    if (plan.kind === 'train-smoke') {
      return !result.sessionId && result.epochs === 1 && Number.isFinite(result.lossBefore) && Number.isFinite(result.lossAfter);
    }
    if (plan.kind !== 'agent' || typeof result.output !== 'string' || !result.output.trim()) return false;
    if (plan.mode !== 'native') return result.sessionId === undefined;
    if (!result.sessionId || typeof result.sessionId !== 'string') return false;
    const session = this.deps.store.getSession(result.sessionId);
    return Boolean(session?.native && session.hostId === plan.hostId && session.harness === plan.harness &&
      session.taskId === jobId && session.sessionId === result.sessionId);
  }

  private fail(job: AssistantJob, description: string, status: 'failed' | 'interrupted' = 'failed'): void {
    job.error = description.slice(0, 2000);
    this.update(job, status, job.error);
  }

  private persistUpdate(job: AssistantJob, status: JobStatus, message: string): void {
    job.updatedAt = now();
    job.status = status;
    job.logs.push({ at: job.updatedAt, message });
    this.deps.store.saveJob(job);
  }

  private update(job: AssistantJob, status: JobStatus, message: string): void {
    const persisted = this.deps.store.withTransaction(() => {
      const existing = this.deps.store.getJob(job.id);
      if (existing && terminal.has(existing.status)) {
        return false;
      }
      this.persistUpdate(job, status, message);
      return true;
    });
    if (persisted) this.deps.publish(job);
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled(this.pending);
  }
}

export class RejectedDispatch extends Error {}

import crypto from 'node:crypto';
import {
  MAX_ARTIFACTS_PER_MESSAGE,
  MAX_ARTIFACT_BYTES,
  type ApprovalRequest,
  type ApprovalRisk,
  type AssistantKind,
  type ExecutionPlan,
  type ExecutionReceipt,
  type ExternalVisibility,
  type HostInfo,
  type PlanStep,
  type PlanStepKind,
  type SourceCapabilityProfile,
  type SourceKind,
  type SubmitPlanInput,
  type VisibilityAck,
  type WritebackRequest,
  type ArtifactAttachment,
} from '@multiharness/protocol';
import type { SqliteStore } from '../store/sqliteStore.js';
import type { ApprovalGate } from './approvalGate.js';
import { isProjectPath } from './assistant.js';

export const VISIBILITY_NOTICE_TEXT = '任务会在平台折叠，原客户端可能保留记录';
const DEFAULT_MAX_PARALLEL_SUBTASKS = 2;
const DEFAULT_PLAN_TTL_MS = 30 * 60_000;
const VALID_ASSISTANTS = new Set<AssistantKind>(['codex', 'gemini', 'deepseek', 'antigravity']);
const VALID_STEP_KINDS = new Set<PlanStepKind>([
  'reply',
  'native_continue',
  'native_create',
  'background_readonly',
  'compute_train',
  'patch_transfer',
  'writeback',
]);

export interface StepExecutionContext {
  plan: ExecutionPlan;
  step: PlanStep;
  attemptId: string;
  signal: AbortSignal;
}

export interface StepExecutionResult {
  status?: 'completed' | 'failed' | 'blocked' | 'needs_reconcile' | 'cancelled';
  output?: string;
  sessionId?: string;
  externalSessionId?: string;
  requestedTool?: string;
  error?: string;
}

export interface PlanCoordinatorDeps {
  hubHostId: string;
  store: SqliteStore;
  approvals: ApprovalGate;
  hosts: () => HostInfo[];
  publishPlan: (plan: ExecutionPlan) => void;
  runBackgroundStep: (ctx: StepExecutionContext) => Promise<StepExecutionResult>;
  runNativeStep: (ctx: StepExecutionContext) => Promise<StepExecutionResult>;
  runComputeStep: (ctx: StepExecutionContext) => Promise<StepExecutionResult>;
  checkCapability?: (
    hostId: string,
    sourceKind: SourceKind,
    accountScope?: string,
  ) => SourceCapabilityProfile | undefined;
  now?: () => number;
  defaultPlanTtlMs?: number;
}

export interface ModifyPlanInput {
  goal?: string;
  mode?: 'auto' | 'native' | 'background';
  strictNoTrace?: boolean;
  targetHostId?: string;
  targetHarness?: AssistantKind;
  targetCwd?: string;
  externalSessionId?: string;
  accountScope?: string;
  model?: string;
  thinking?: string;
  subtasks?: SubmitPlanInput['subtasks'];
  maxParallelSubtasks?: number;
  reason?: string;
  ttlMs?: number;
}

export interface FollowUpNativeProposal {
  planId: string;
  stepId: string;
  requestedTool: string;
  createdAt: string;
  suggestedInput: SubmitPlanInput;
}

export interface WritebackState {
  approvalId: string;
  request: WritebackRequest;
  contentDigest: string;
  status: 'awaiting_approval' | 'approved' | 'dispatched' | 'completed' | 'denied' | 'expired' | 'failed';
  output?: string;
  sessionId?: string;
  externalSessionId?: string;
  error?: string;
  updatedAt: string;
}

interface PendingVisibilityAck {
  ackKey: string;
  hostId: string;
  accountScope: string;
  sourceKind: SourceKind;
  configHash: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function computeVisibilityAckKey(
  hostId: string,
  accountScope: string,
  sourceKind: SourceKind,
  configHash: string,
): string {
  return sha256Hex(JSON.stringify([hostId, accountScope, sourceKind, configHash]));
}

function defaultSourceKindForHarness(harness?: AssistantKind): SourceKind {
  switch (harness) {
    case 'codex':
      return 'codex_cli';
    case 'gemini':
      return 'gemini_cli';
    case 'deepseek':
      return 'dsh';
    case 'antigravity':
      return 'antigravity_cli';
    default:
      return 'simulator';
  }
}

function isNativeStepKind(kind: PlanStepKind): boolean {
  return kind === 'native_continue' || kind === 'native_create' || kind === 'writeback';
}

function canonicalizePlanSpec(spec: {
  version: number;
  intent: string;
  userRequestedMode?: 'auto' | 'native' | 'background';
  chosenMode: ExecutionPlan['chosenMode'];
  strictNoTrace: boolean;
  allowedStepIds: string[];
  steps: PlanStep[];
}): string {
  const canonicalSteps = spec.steps.map((s) => ({
    stepId: s.stepId,
    title: s.title,
    kind: s.kind,
    hostId: s.hostId,
    accountScope: s.accountScope ?? null,
    sourceKind: s.sourceKind ?? null,
    harness: s.harness ?? null,
    model: s.model ?? null,
    thinking: s.thinking ?? null,
    cwd: s.cwd ?? null,
    externalSessionId: s.externalSessionId ?? null,
    readOnly: s.readOnly,
    allowWrite: s.allowWrite,
    dependsOn: s.dependsOn ? [...s.dependsOn] : [],
    inputSlice: s.inputSlice ?? null,
    attachments: (s.attachments ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
      contentDigest: sha256Hex(a.content),
    })),
    estimatedVisibility: s.estimatedVisibility,
  }));

  return JSON.stringify({
    version: spec.version,
    intent: spec.intent,
    userRequestedMode: spec.userRequestedMode ?? 'auto',
    chosenMode: spec.chosenMode,
    strictNoTrace: spec.strictNoTrace,
    allowedStepIds: [...spec.allowedStepIds],
    steps: canonicalSteps,
  });
}

function validateAndNormalizeAttachments(
  rawAttachments:
    | Array<Omit<ArtifactAttachment, 'id' | 'sizeBytes'> & { id?: string; sizeBytes?: number }>
    | undefined,
  stepId: string,
): ArtifactAttachment[] | undefined {
  if (rawAttachments === undefined) return undefined;
  if (!Array.isArray(rawAttachments)) {
    throw new Error(`子任务 ${stepId} 的附件列表格式无效。`);
  }
  if (rawAttachments.length > MAX_ARTIFACTS_PER_MESSAGE) {
    throw new Error(
      `子任务 ${stepId} 附件数量超出上限（最多 ${MAX_ARTIFACTS_PER_MESSAGE} 个，当前 ${rawAttachments.length} 个）。`,
    );
  }
  return rawAttachments.map((att, idx) => {
    if (!att || typeof att.content !== 'string' || typeof att.name !== 'string' || !att.name.trim()) {
      throw new Error(`子任务 ${stepId} 的第 ${idx + 1} 个附件无效。`);
    }
    const byteLength = Buffer.byteLength(att.content, 'utf8');
    if (byteLength > MAX_ARTIFACT_BYTES || (typeof att.sizeBytes === 'number' && att.sizeBytes > MAX_ARTIFACT_BYTES)) {
      throw new Error(
        `子任务 ${stepId} 附件 "${att.name}" 大小超出上限（最大 ${MAX_ARTIFACT_BYTES} 字节）。`,
      );
    }
    return {
      id: att.id?.trim() || `att_${crypto.randomUUID().slice(0, 12)}`,
      name: att.name.trim(),
      kind: att.kind,
      mimeType: att.mimeType || 'text/plain',
      content: att.content,
      sizeBytes: byteLength,
    };
  });
}

function validateDagCycles(steps: PlanStep[]): void {
  const stepIds = new Set<string>();
  for (const step of steps) {
    if (!step.stepId || !step.stepId.trim()) {
      throw new Error('子任务缺少有效的 stepId。');
    }
    if (stepIds.has(step.stepId)) {
      throw new Error(`子任务 stepId 重复: ${step.stepId}`);
    }
    stepIds.add(step.stepId);
  }

  const adj = new Map<string, string[]>();
  for (const step of steps) {
    const deps = step.dependsOn ?? [];
    for (const dep of deps) {
      if (dep === step.stepId) {
        throw new Error(`检测到自依赖环: ${step.stepId}`);
      }
      if (!stepIds.has(dep)) {
        throw new Error(`子任务 ${step.stepId} 依赖未知步骤: ${dep}`);
      }
    }
    adj.set(step.stepId, deps);
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const state = new Map<string, number>();
  const dfs = (id: string): void => {
    state.set(id, 1);
    for (const dep of adj.get(id) ?? []) {
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        throw new Error(`检测到子任务循环依赖: ${id} -> ${dep}`);
      }
      if (depState === 0) {
        dfs(dep);
      }
    }
    state.set(id, 2);
  };

  for (const step of steps) {
    if ((state.get(step.stepId) ?? 0) === 0) {
      dfs(step.stepId);
    }
  }
}

export class PlanCoordinator {
  private readonly shutdown = new AbortController();
  private readonly pending = new Set<Promise<void>>();
  private readonly activeVersions = new Map<string, number>();
  private readonly approvalControllers = new Map<string, AbortController>();
  private readonly runControllers = new Map<string, AbortController>();
  private readonly pendingVisibilityAcks = new Map<string, PendingVisibilityAck[]>();
  private readonly initialRequestDigests = new Map<string, string>();
  private readonly maxParallelByPlan = new Map<string, number>();
  private readonly followUpProposals = new Map<string, FollowUpNativeProposal[]>();
  private readonly writebacks = new Map<string, WritebackState>();
  private readonly writebackByRequestId = new Map<string, string>();
  private readonly writebackPromises = new Map<string, Promise<WritebackState>>();

  constructor(private readonly deps: PlanCoordinatorDeps) {}

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private resolveCapability(
    host: HostInfo,
    sourceKind: SourceKind,
    accountScope: string,
  ): SourceCapabilityProfile | undefined {
    const fromCallback = this.deps.checkCapability?.(host.hostId, sourceKind, accountScope);
    if (fromCallback) return fromCallback;

    const fromHost = host.capabilities?.find(
      (c) =>
        c.hostId === host.hostId &&
        c.sourceKind === sourceKind &&
        c.accountScope === accountScope,
    );
    if (fromHost) return fromHost;

    const fromStore = this.deps.store
      .listSourceCapabilities(host.hostId)
      .find((c) => c.sourceKind === sourceKind && c.accountScope === accountScope);
    if (fromStore) return fromStore;

    // Fallback: match without accountScope only if caller omitted accountScope ('default')
    if (accountScope === 'default') {
      return (
        host.capabilities?.find((c) => c.hostId === host.hostId && c.sourceKind === sourceKind) ??
        this.deps.store.listSourceCapabilities(host.hostId).find((c) => c.sourceKind === sourceKind)
      );
    }
    return undefined;
  }

  private validateTargetHostAndStep(
    step: {
      stepId: string;
      kind: PlanStepKind;
      hostId: string;
      harness?: AssistantKind;
      model?: string;
      thinking?: string;
      cwd?: string;
      externalSessionId?: string;
      readOnly: boolean;
      allowWrite: boolean;
    },
    hosts: HostInfo[],
    accountScope: string,
    userRequestedMode: 'auto' | 'native' | 'background',
  ): { host: HostInfo; sourceKind: SourceKind; cap?: SourceCapabilityProfile } {
    if (!VALID_STEP_KINDS.has(step.kind)) {
      throw new Error(`不支持的步骤类型: ${String(step.kind)}`);
    }

    const host = hosts.find((h) => h.hostId === step.hostId);
    if (!host) {
      throw new Error(`目标主机不存在: ${step.hostId}（禁止静默切换主机）。`);
    }
    if (!host.online) {
      throw new Error(`目标主机 ${step.hostId} 当前离线（禁止静默切换主机）。`);
    }
    if (host.mode === 'hub-only') {
      throw new Error(`主机 ${step.hostId} 仅作主控，不能执行任务步骤。`);
    }

    if (userRequestedMode === 'background') {
      if (!step.readOnly || step.allowWrite || (step.kind !== 'background_readonly' && step.kind !== 'reply')) {
        throw new Error(
          `用户已指定后台只读模式，步骤 ${step.stepId} 请求写入或工具权限已被立即阻断（禁止降级或改走原生）。`,
        );
      }
    }

    if (step.kind === 'background_readonly') {
      if (!step.readOnly || step.allowWrite) {
        throw new Error(`后台只读步骤 ${step.stepId} 必须保持 readOnly=true 且 allowWrite=false。`);
      }
    }

    if (step.kind === 'writeback' || step.kind === 'patch_transfer') {
      throw new Error(`步骤 ${step.stepId} (${step.kind}) 必须通过独立的审批流程发起，不可并入只读计划。`);
    }

    const sourceKind = defaultSourceKindForHarness(step.harness);
    const cap = step.harness ? this.resolveCapability(host, sourceKind, accountScope) : undefined;

    if (step.kind === 'reply') {
      return { host, sourceKind, cap };
    }

    if (step.kind === 'compute_train') {
      if (
        host.jobs &&
        host.jobs.length > 0 &&
        !host.jobs.some((j) => j === 'train-smoke' || j === 'compute_train')
      ) {
        throw new Error(`主机 ${host.hostId} 未注册计算训练任务。`);
      }
      return { host, sourceKind: 'simulator', cap };
    }

    if (!step.harness || !VALID_ASSISTANTS.has(step.harness)) {
      throw new Error(`步骤 ${step.stepId} 缺少有效助理类型。`);
    }

    const detected = host.harnesses.find((h) => h.kind === step.harness);
    if (!detected || !detected.available) {
      throw new Error(`目标主机 ${host.hostId} 上的 ${step.harness} 不可用（禁止静默切换代理或主机）。`);
    }

    if (isNativeStepKind(step.kind)) {
      if (detected.acp !== true) {
        throw new Error(`目标主机 ${host.hostId} 上的 ${step.harness} 不支持原生 ACP 会话。`);
      }
      if (!isProjectPath(step.cwd, host.platform)) {
        throw new Error(`原生步骤 ${step.stepId} 需要执行设备 ${host.hostId} 上的有效绝对工作目录 cwd。`);
      }
      if (step.kind === 'native_continue') {
        if (!step.externalSessionId || !step.externalSessionId.trim()) {
          throw new Error(`继续已有原生会话的步骤 ${step.stepId} 必须严格绑定 externalSessionId。`);
        }
        if (cap && !cap.canContinueSameThread) {
          throw new Error(
            `来源 ${sourceKind} 在 ${host.hostId} 上不支持同线程继续（禁止静默新建线程替代）。`,
          );
        }
      }
      if (step.kind === 'native_create' && step.externalSessionId) {
        throw new Error('已指定 externalSessionId 时必须严格绑定原线程，禁止转为新建会话。');
      }
    }

    if (step.model !== undefined) {
      if (typeof step.model !== 'string' || !step.model.trim() || step.model !== step.model.trim()) {
        throw new Error(`步骤 ${step.stepId} 的模型标识无效。`);
      }
      if (detected.assistantModels) {
        const selected = detected.assistantModels.find((m) => m.id === step.model);
        if (!selected) {
          throw new Error(
            `主机 ${host.hostId} 的 ${step.harness} 不支持模型 ${step.model}（禁止静默切换模型）。`,
          );
        }
        if (selected.available === false) {
          throw new Error(
            `模型 ${step.model} 当前离线（禁止自动切换为其他本地或云端模型）。`,
          );
        }
        if (step.thinking !== undefined) {
          if (
            typeof step.thinking !== 'string' ||
            !step.thinking.trim() ||
            !selected.thinking.includes(step.thinking)
          ) {
            throw new Error(`模型 ${step.model} 不支持思考强度 ${String(step.thinking)}。`);
          }
        }
      }
    } else if (step.thinking !== undefined) {
      if (typeof step.thinking !== 'string' || !step.thinking.trim()) {
        throw new Error(`步骤 ${step.stepId} 的思考强度无效。`);
      }
      if (detected.assistantModels) {
        const defaultModel = detected.assistantModels.find((m) => m.isDefault);
        if (!defaultModel || !defaultModel.thinking.includes(step.thinking)) {
          throw new Error('指定思考强度时必须选择支持该档位的具体模型。');
        }
      }
    }

    return { host, sourceKind, cap };
  }

  private buildAndValidateSteps(
    input: {
      goal: string;
      assistant: AssistantKind;
      model?: string;
      thinking?: string;
      mode?: 'auto' | 'native' | 'background';
      strictNoTrace: boolean;
      targetHostId?: string;
      targetHarness?: AssistantKind;
      targetCwd?: string;
      externalSessionId?: string;
      accountScope?: string;
      subtasks?: SubmitPlanInput['subtasks'];
    },
    hosts: HostInfo[],
  ): {
    steps: PlanStep[];
    allowedStepIds: string[];
    chosenMode: ExecutionPlan['chosenMode'];
    visibilityNotice?: string;
    pendingAcks: PendingVisibilityAck[];
    scopeKind: ApprovalRequest['scopeKind'];
    risk: ApprovalRisk;
  } {
    const userRequestedMode = input.mode ?? 'auto';
    if (!['auto', 'native', 'background'].includes(userRequestedMode)) {
      throw new Error(`无效的执行模式: ${String(userRequestedMode)}`);
    }

    const accountScope = input.accountScope?.trim() || 'default';
    const defaultHostId = input.targetHostId?.trim() || this.deps.hubHostId;
    const defaultHarness = input.targetHarness ?? input.assistant;

    const rawSteps: Array<{
      stepId: string;
      title: string;
      kind: PlanStepKind;
      hostId: string;
      harness?: AssistantKind;
      model?: string;
      thinking?: string;
      cwd?: string;
      externalSessionId?: string;
      readOnly: boolean;
      allowWrite: boolean;
      dependsOn?: string[];
      inputSlice?: string;
      attachments?: Array<Omit<ArtifactAttachment, 'id' | 'sizeBytes'> & { id?: string; sizeBytes?: number }>;
    }> = [];

    if (input.subtasks && input.subtasks.length > 0) {
      for (const st of input.subtasks) {
        const stHarness = st.harness ?? defaultHarness;
        const stHostId = st.hostId || defaultHostId;
        let stKind = st.kind;
        let stExternalId = input.externalSessionId;

        if (stKind === 'native_continue') {
          stExternalId = input.externalSessionId;
        } else if (stKind !== 'native_create') {
          stExternalId = undefined;
        }

        const stepHost = hosts.find((h) => h.hostId === stHostId);
        const resolvedCwd = isNativeStepKind(stKind)
          ? st.cwd ?? input.targetCwd ?? stepHost?.nativeCwd
          : st.cwd;

        rawSteps.push({
          stepId: st.stepId,
          title: st.title?.trim() || st.stepId,
          kind: stKind,
          hostId: stHostId,
          harness: stHarness,
          model: st.model ?? input.model,
          thinking: st.thinking ?? input.thinking,
          cwd: resolvedCwd,
          externalSessionId: stExternalId,
          readOnly: st.readOnly,
          allowWrite: st.kind === 'background_readonly' || st.kind === 'reply' ? false : !st.readOnly,
          dependsOn: st.dependsOn,
          inputSlice: st.inputSlice,
          attachments: st.attachments,
        });
      }
    } else {
      const targetHost = hosts.find((h) => h.hostId === defaultHostId);
      let kind: PlanStepKind;
      if (userRequestedMode === 'background') {
        if (input.externalSessionId || input.targetCwd) {
          throw new Error('用户已指定后台只读模式，不能同时要求原生会话绑定或项目目录写入。');
        }
        kind = 'background_readonly';
      } else if (userRequestedMode === 'native') {
        kind = input.externalSessionId ? 'native_continue' : 'native_create';
      } else {
        // auto
        if (input.externalSessionId) {
          kind = 'native_continue';
        } else if (input.targetCwd) {
          kind = 'native_create';
        } else {
          kind = 'background_readonly';
        }
      }

      const isNative = isNativeStepKind(kind);
      const cwd = isNative ? input.targetCwd ?? targetHost?.nativeCwd : undefined;
      rawSteps.push({
        stepId: 'step_1',
        title: input.goal.slice(0, 80),
        kind,
        hostId: defaultHostId,
        harness: defaultHarness,
        model: input.model,
        thinking: input.thinking,
        cwd,
        externalSessionId: kind === 'native_continue' ? input.externalSessionId : undefined,
        readOnly: !isNative,
        allowWrite: isNative,
        inputSlice: input.goal,
      });
    }

    if (userRequestedMode === 'native' && !rawSteps.some((s) => isNativeStepKind(s.kind))) {
      throw new Error('用户已指定原生模式，计划中必须包含原生会话步骤（禁止静默降级为后台只读）。');
    }

    if (input.externalSessionId) {
      const hasNativeCreateWithoutBind = rawSteps.some((s) => s.kind === 'native_create');
      if (hasNativeCreateWithoutBind) {
        throw new Error('已指定 externalSessionId 时必须严格绑定原线程，禁止静默新建会话。');
      }
    }

    const validatedSteps: PlanStep[] = [];
    const pendingAcks: PendingVisibilityAck[] = [];
    const seenAckKeys = new Set<string>();
    let visibilityNotice: string | undefined;

    for (const raw of rawSteps) {
      const attachments = validateAndNormalizeAttachments(raw.attachments, raw.stepId);
      const { host, sourceKind, cap } = this.validateTargetHostAndStep(
        raw,
        hosts,
        accountScope,
        userRequestedMode,
      );

      let estimatedVisibility: ExternalVisibility = 'not_applicable';
      if (raw.kind === 'background_readonly') {
        const isolation = cap?.backgroundHistoryIsolation ?? 'unverified';
        if (input.strictNoTrace && isolation !== 'isolated_verified') {
          throw new Error(
            `已开启严格无痕模式，但 ${host.hostId}/${sourceKind} (${accountScope}) 隔离等级为 ${isolation}，缺少 isolated_verified 证据，已阻断执行。`,
          );
        }
        estimatedVisibility = isolation;
        if (!input.strictNoTrace && isolation !== 'isolated_verified') {
          const configHash = cap?.configHash ?? 'default';
          const ackKey = computeVisibilityAckKey(host.hostId, accountScope, sourceKind, configHash);
          const existingAck = this.deps.store.getVisibilityAck(ackKey);
          if (!existingAck) {
            visibilityNotice = VISIBILITY_NOTICE_TEXT;
            if (!seenAckKeys.has(ackKey)) {
              seenAckKeys.add(ackKey);
              pendingAcks.push({
                ackKey,
                hostId: host.hostId,
                accountScope,
                sourceKind,
                configHash,
              });
            }
          }
        }
      } else if (isNativeStepKind(raw.kind)) {
        estimatedVisibility = cap?.nativeVisibility ?? 'verified_visible';
      }

      validatedSteps.push({
        stepId: raw.stepId,
        title: raw.title,
        kind: raw.kind,
        hostId: raw.hostId,
        accountScope,
        sourceKind: raw.kind === 'reply' ? undefined : sourceKind,
        harness: raw.harness,
        model: raw.model,
        thinking: raw.thinking,
        cwd: raw.cwd,
        externalSessionId: raw.externalSessionId,
        readOnly: raw.readOnly,
        allowWrite: raw.allowWrite,
        dependsOn: raw.dependsOn ? [...raw.dependsOn] : undefined,
        inputSlice: raw.inputSlice,
        attachments,
        estimatedVisibility,
        reason: isNativeStepKind(raw.kind)
          ? `原生执行 (${raw.kind} @ ${raw.hostId})`
          : raw.kind === 'compute_train'
            ? `受控计算任务 (${raw.hostId})`
            : `后台只读分析 (${raw.hostId})`,
      });
    }

    validateDagCycles(validatedSteps);

    const allowedStepIds = validatedSteps
      .filter((s) => s.readOnly === true && s.allowWrite === false)
      .map((s) => s.stepId);

    for (const id of allowedStepIds) {
      const s = validatedSteps.find((x) => x.stepId === id)!;
      if (s.readOnly !== true || s.allowWrite !== false) {
        throw new Error(`只读授权范围中的步骤 ${id} 违反只读约束。`);
      }
    }

    const allReadOnly = validatedSteps.every((s) => s.readOnly === true && s.allowWrite === false);
    const allNative = validatedSteps.every((s) => isNativeStepKind(s.kind));
    const allBackground = validatedSteps.every((s) => s.kind === 'background_readonly');
    const allReply = validatedSteps.every((s) => s.kind === 'reply');

    const chosenMode: ExecutionPlan['chosenMode'] = allReply
      ? 'reply'
      : allNative
        ? 'native'
        : allBackground
          ? 'background'
          : 'mixed';

    const scopeKind: ApprovalRequest['scopeKind'] = allReadOnly
      ? 'readonly_plan'
      : validatedSteps.some((s) => s.kind === 'compute_train') && !validatedSteps.some((s) => isNativeStepKind(s.kind))
        ? 'experiment'
        : 'write';

    const risk: ApprovalRisk = scopeKind === 'readonly_plan' ? 'low' : scopeKind === 'experiment' ? 'medium' : 'high';

    return {
      steps: validatedSteps,
      allowedStepIds,
      chosenMode,
      visibilityNotice,
      pendingAcks,
      scopeKind,
      risk,
    };
  }

  private createPlanApproval(
    plan: ExecutionPlan,
    assistant: AssistantKind,
    scopeKind: ApprovalRequest['scopeKind'],
    risk: ApprovalRisk,
  ): { approval: ApprovalRequest; promise: Promise<{ decision: 'approve' | 'deny' | 'approve_with_note'; note?: string }> } {
    this.approvalControllers.get(plan.planId)?.abort();
    const controller = new AbortController();
    this.approvalControllers.set(plan.planId, controller);
    const signal = AbortSignal.any([this.shutdown.signal, controller.signal]);

    const stepSummary = plan.steps
      .map(
        (s) =>
          `${s.stepId}: ${s.kind} @ ${s.hostId}${s.harness ? `/${s.harness}` : ''}${s.model ? ` (${s.model})` : ''}${s.cwd ? ` cwd=${s.cwd}` : ''}${s.externalSessionId ? ` ext=${s.externalSessionId}` : ''} [visibility=${s.estimatedVisibility}]`,
      )
      .join('\n');

    const boundMeta: Record<string, string> = {
      planId: plan.planId,
      requestId: plan.requestId,
      chosenMode: plan.chosenMode,
      strictNoTrace: String(plan.strictNoTrace),
      allowedStepIds: JSON.stringify(plan.allowedStepIds),
    };

    const { approval, promise } = this.deps.approvals.request({
      sessionId: plan.planId,
      address: { hostId: this.deps.hubHostId, harness: assistant, sessionId: plan.planId },
      title: `计划审批 v${plan.version} · ${plan.chosenMode} (${plan.steps.length} 步)`,
      description: [plan.intent, stepSummary, plan.visibilityNotice].filter(Boolean).join('\n\n'),
      commandOrAction: `${scopeKind ?? 'readonly_plan'} digest=${plan.digest.slice(0, 12)} v${plan.version}`,
      risk,
      signal,
      scopeKind,
      planDigest: plan.digest,
      planVersion: plan.version,
      expiresAt: plan.expiresAt,
      visibilityNotice: plan.visibilityNotice,
      boundMeta,
    });

    return { approval, promise };
  }

  submitPlan(input: SubmitPlanInput, opts?: { ttlMs?: number }): ExecutionPlan {
    this.shutdown.signal.throwIfAborted();

    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
    const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    if (!requestId || !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId)) {
      throw new Error('请提供有效的 requestId。');
    }
    if (!goal || goal.length > 16_000) {
      throw new Error('请提供有效的任务目标 goal。');
    }
    if (!VALID_ASSISTANTS.has(input.assistant)) {
      throw new Error(`不支持的助理类型: ${String(input.assistant)}`);
    }

    const strictNoTrace = Boolean(input.strictNoTrace);
    const hosts = this.deps.hosts();
    const built = this.buildAndValidateSteps(
      {
        goal,
        assistant: input.assistant,
        model: input.model,
        thinking: input.thinking,
        mode: input.mode,
        strictNoTrace,
        targetHostId: input.targetHostId,
        targetHarness: input.targetHarness,
        targetCwd: input.targetCwd,
        externalSessionId: input.externalSessionId,
        accountScope: input.accountScope,
        subtasks: input.subtasks,
      },
      hosts,
    );

    const v1Digest = sha256Hex(
      canonicalizePlanSpec({
        version: 1,
        intent: goal,
        userRequestedMode: input.mode ?? 'auto',
        chosenMode: built.chosenMode,
        strictNoTrace,
        allowedStepIds: built.allowedStepIds,
        steps: built.steps,
      }),
    );

    const existing = this.deps.store.getPlanByRequestId(requestId);
    if (existing) {
      const recordedInitialDigest = this.initialRequestDigests.get(requestId) ?? existing.digest;
      if (recordedInitialDigest !== v1Digest) {
        throw new Error(`requestId ${requestId} 已用于另一个不同的计划。`);
      }
      return existing;
    }

    const nowMs = this.nowMs();
    const createdAt = new Date(nowMs).toISOString();
    const ttlMs = opts?.ttlMs ?? this.deps.defaultPlanTtlMs ?? DEFAULT_PLAN_TTL_MS;
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const maxParallel =
      typeof input.maxParallelSubtasks === 'number' && input.maxParallelSubtasks >= 1
        ? Math.floor(input.maxParallelSubtasks)
        : DEFAULT_MAX_PARALLEL_SUBTASKS;

    const plan: ExecutionPlan = {
      planId: `pln_${crypto.randomUUID().slice(0, 12)}`,
      requestId,
      version: 1,
      digest: v1Digest,
      intent: goal,
      userRequestedMode: input.mode ?? 'auto',
      chosenMode: built.chosenMode,
      strictNoTrace,
      steps: built.steps,
      allowedStepIds: built.allowedStepIds,
      status: 'awaiting_approval',
      receipts: [],
      visibilityNotice: built.visibilityNotice,
      expiresAt,
      createdAt,
      updatedAt: createdAt,
    };

    this.initialRequestDigests.set(requestId, v1Digest);
    this.maxParallelByPlan.set(plan.planId, maxParallel);
    this.activeVersions.set(plan.planId, plan.version);
    if (built.pendingAcks.length > 0) {
      this.pendingVisibilityAcks.set(plan.planId, built.pendingAcks);
    }

    const { approval, promise } = this.createPlanApproval(
      plan,
      input.assistant,
      built.scopeKind,
      built.risk,
    );
    plan.approvalId = approval.id;

    this.deps.store.savePlan(plan);
    this.deps.publishPlan(plan);

    this.watchPlanApproval(plan.planId, approval.id, plan.version, built.scopeKind ?? 'readonly_plan', promise);

    return plan;
  }

  modifyPlan(planId: string, patch: ModifyPlanInput): ExecutionPlan {
    this.shutdown.signal.throwIfAborted();
    const existing = this.deps.store.getPlan(planId);
    if (!existing) {
      throw new Error(`计划不存在: ${planId}`);
    }

    // Stop any running execution or pending approval of the previous version immediately.
    this.runControllers.get(planId)?.abort();
    this.approvalControllers.get(planId)?.abort();
    if (existing.approvalId) {
      const oldApproval = this.deps.store.getApproval(existing.approvalId);
      if (oldApproval && oldApproval.state === 'pending') {
        this.deps.store.upsertApproval({
          ...oldApproval,
          state: 'expired',
          resolvedAt: this.nowIso(),
        });
      }
    }

    const firstStep = existing.steps[0];
    const nextGoal = patch.goal?.trim() || existing.intent;
    const nextMode = patch.mode ?? existing.userRequestedMode ?? 'auto';
    const nextStrictNoTrace = patch.strictNoTrace ?? existing.strictNoTrace;
    const nextAssistant: AssistantKind = firstStep?.harness ?? 'codex';

    const nextSubtasks: SubmitPlanInput['subtasks'] =
      patch.subtasks ??
      existing.steps.map((s) => ({
        stepId: s.stepId,
        title: s.title,
        kind: s.kind,
        hostId: patch.targetHostId ?? s.hostId,
        harness: patch.targetHarness ?? s.harness,
        model: patch.model !== undefined ? patch.model : s.model,
        thinking: patch.thinking !== undefined ? patch.thinking : s.thinking,
        cwd: patch.targetCwd ?? s.cwd,
        readOnly: s.readOnly,
        dependsOn: s.dependsOn,
        inputSlice: s.inputSlice,
        attachments: s.attachments,
      }));

    const hosts = this.deps.hosts();
    const built = this.buildAndValidateSteps(
      {
        goal: nextGoal,
        assistant: nextAssistant,
        model: patch.model,
        thinking: patch.thinking,
        mode: nextMode,
        strictNoTrace: nextStrictNoTrace,
        targetHostId: patch.targetHostId ?? firstStep?.hostId,
        targetHarness: patch.targetHarness ?? firstStep?.harness,
        targetCwd: patch.targetCwd ?? firstStep?.cwd,
        externalSessionId: patch.externalSessionId ?? firstStep?.externalSessionId,
        accountScope: patch.accountScope ?? firstStep?.accountScope,
        subtasks: nextSubtasks,
      },
      hosts,
    );

    const nextVersion = existing.version + 1;
    const nextDigest = sha256Hex(
      canonicalizePlanSpec({
        version: nextVersion,
        intent: nextGoal,
        userRequestedMode: nextMode,
        chosenMode: built.chosenMode,
        strictNoTrace: nextStrictNoTrace,
        allowedStepIds: built.allowedStepIds,
        steps: built.steps,
      }),
    );

    const nowMs = this.nowMs();
    const updatedAt = new Date(nowMs).toISOString();
    const ttlMs = patch.ttlMs ?? this.deps.defaultPlanTtlMs ?? DEFAULT_PLAN_TTL_MS;

    const modelOrHostChanged =
      patch.model !== undefined ||
      patch.thinking !== undefined ||
      patch.targetHostId !== undefined;
    const approvalScopeKind: ApprovalRequest['scopeKind'] =
      built.scopeKind !== 'readonly_plan'
        ? built.scopeKind
        : modelOrHostChanged && !patch.subtasks
          ? 'model_switch'
          : patch.subtasks
            ? 'scope_expand'
            : 'readonly_plan';

    const updatedPlan: ExecutionPlan = {
      ...existing,
      version: nextVersion,
      digest: nextDigest,
      intent: nextGoal,
      userRequestedMode: nextMode,
      chosenMode: built.chosenMode,
      strictNoTrace: nextStrictNoTrace,
      steps: built.steps,
      allowedStepIds: built.allowedStepIds,
      status: 'awaiting_approval',
      receipts: [],
      visibilityNotice: built.visibilityNotice,
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      updatedAt,
    };

    if (typeof patch.maxParallelSubtasks === 'number' && patch.maxParallelSubtasks >= 1) {
      this.maxParallelByPlan.set(planId, Math.floor(patch.maxParallelSubtasks));
    }
    this.activeVersions.set(planId, nextVersion);
    if (built.pendingAcks.length > 0) {
      this.pendingVisibilityAcks.set(planId, built.pendingAcks);
    } else {
      this.pendingVisibilityAcks.delete(planId);
    }

    const { approval, promise } = this.createPlanApproval(
      updatedPlan,
      nextAssistant,
      approvalScopeKind,
      built.risk,
    );
    updatedPlan.approvalId = approval.id;

    this.deps.store.savePlan(updatedPlan);
    this.deps.publishPlan(updatedPlan);

    this.watchPlanApproval(
      updatedPlan.planId,
      approval.id,
      updatedPlan.version,
      approvalScopeKind ?? 'readonly_plan',
      promise,
    );

    return updatedPlan;
  }

  private watchPlanApproval(
    planId: string,
    approvalId: string,
    version: number,
    scopeKind: NonNullable<ApprovalRequest['scopeKind']>,
    promise: Promise<{ decision: 'approve' | 'deny' | 'approve_with_note'; note?: string }>,
  ): void {
    const task = promise
      .then(async ({ decision }) => {
        if (this.activeVersions.get(planId) !== version) return;

        if (decision === 'deny') {
          const deniedPlan = this.deps.store.withTransaction(() => {
            const current = this.deps.store.getPlan(planId);
            if (!current || current.version !== version || current.approvalId !== approvalId) {
              return null;
            }
            if (current.status !== 'awaiting_approval') return null;
            const next: ExecutionPlan = {
              ...current,
              status: 'denied',
              updatedAt: this.nowIso(),
            };
            this.deps.store.savePlan(next);
            return next;
          });
          if (deniedPlan) {
            this.deps.publishPlan(deniedPlan);
          }
          return;
        }

        const verified = this.deps.store.withTransaction(() => {
          const currentPlan = this.deps.store.getPlan(planId);
          const currentApproval = this.deps.store.getApproval(approvalId);
          if (!currentPlan || !currentApproval) {
            return { ok: false as const, plan: currentPlan, reason: 'missing' };
          }
          if (
            currentPlan.version !== version ||
            currentPlan.approvalId !== approvalId ||
            currentPlan.status !== 'awaiting_approval'
          ) {
            return { ok: false as const, plan: currentPlan, reason: 'stale_plan' };
          }
          if (
            currentApproval.state !== 'approved' ||
            currentApproval.planDigest !== currentPlan.digest ||
            currentApproval.planVersion !== currentPlan.version
          ) {
            return { ok: false as const, plan: currentPlan, reason: 'digest_mismatch' };
          }

          const nowMs = this.nowMs();
          const planExpired = nowMs > Date.parse(currentPlan.expiresAt);
          const approvalExpired =
            currentApproval.expiresAt !== undefined && nowMs > Date.parse(currentApproval.expiresAt);
          if (planExpired || approvalExpired) {
            this.deps.store.upsertApproval({
              ...currentApproval,
              state: 'expired',
              resolvedAt: new Date(nowMs).toISOString(),
            });
            const expiredPlan: ExecutionPlan = {
              ...currentPlan,
              status: 'expired',
              updatedAt: new Date(nowMs).toISOString(),
            };
            this.deps.store.savePlan(expiredPlan);
            return { ok: false as const, plan: expiredPlan, reason: 'expired' };
          }

          // Persist first-time visibility acknowledgments on approval.
          const acks = this.pendingVisibilityAcks.get(planId) ?? [];
          const ackAt = new Date(nowMs).toISOString();
          for (const ack of acks) {
            const record: VisibilityAck = {
              ackKey: ack.ackKey,
              hostId: ack.hostId,
              accountScope: ack.accountScope,
              sourceKind: ack.sourceKind,
              configHash: ack.configHash,
              acknowledgedAt: ackAt,
            };
            this.deps.store.saveVisibilityAck(record);
          }
          this.pendingVisibilityAcks.delete(planId);

          const approvedPlan: ExecutionPlan = {
            ...currentPlan,
            status: 'approved',
            updatedAt: ackAt,
          };
          this.deps.store.savePlan(approvedPlan);
          return { ok: true as const, plan: approvedPlan };
        });

        if (!verified.ok) {
          if (verified.reason === 'expired' && verified.plan) {
            this.deps.publishPlan(verified.plan);
          }
          return;
        }

        this.deps.publishPlan(verified.plan);
        await this.executePlanDag(verified.plan, scopeKind);
      })
      .catch(() => {
        if (this.activeVersions.get(planId) !== version) return;
        const expiredPlan = this.deps.store.withTransaction(() => {
          const currentPlan = this.deps.store.getPlan(planId);
          const currentApproval = this.deps.store.getApproval(approvalId);
          if (
            !currentPlan ||
            currentPlan.version !== version ||
            currentPlan.approvalId !== approvalId ||
            currentPlan.status !== 'awaiting_approval'
          ) {
            return null;
          }
          if (currentApproval?.state === 'expired') {
            const next: ExecutionPlan = {
              ...currentPlan,
              status: 'expired',
              updatedAt: this.nowIso(),
            };
            this.deps.store.savePlan(next);
            return next;
          }
          return null;
        });
        if (expiredPlan) {
          this.deps.publishPlan(expiredPlan);
        }
      });

    this.track(task);
  }

  private async executePlanDag(
    approvedPlan: ExecutionPlan,
    scopeKind: NonNullable<ApprovalRequest['scopeKind']>,
  ): Promise<void> {
    if (this.shutdown.signal.aborted) return;
    const planId = approvedPlan.planId;
    const version = approvedPlan.version;
    if (this.activeVersions.get(planId) !== version) return;

    const runController = new AbortController();
    this.runControllers.set(planId, runController);
    const signal = AbortSignal.any([this.shutdown.signal, runController.signal]);

    const stepsToRun =
      scopeKind === 'readonly_plan'
        ? approvedPlan.steps.filter((s) => approvedPlan.allowedStepIds.includes(s.stepId))
        : approvedPlan.steps;

    const concurrency = Math.max(1, this.maxParallelByPlan.get(planId) ?? DEFAULT_MAX_PARALLEL_SUBTASKS);

    let planState = approvedPlan;
    const persistAndPublish = (next: ExecutionPlan): void => {
      planState = next;
      this.deps.store.savePlan(next);
      this.deps.publishPlan(next);
    };

    persistAndPublish({
      ...planState,
      status: 'running',
      updatedAt: this.nowIso(),
    });

    const stepStatus = new Map<string, 'pending' | 'running' | ExecutionReceipt['status']>();
    for (const s of stepsToRun) {
      stepStatus.set(s.stepId, 'pending');
    }

    const inFlight = new Map<string, Promise<{ stepId: string; receipt: ExecutionReceipt }>>();

    const upsertReceipt = (receipt: ExecutionReceipt): void => {
      const idx = planState.receipts.findIndex(
        (r) => r.stepId === receipt.stepId && r.attemptId === receipt.attemptId,
      );
      const nextReceipts = [...planState.receipts];
      if (idx >= 0) {
        nextReceipts[idx] = receipt;
      } else {
        nextReceipts.push(receipt);
      }
      persistAndPublish({
        ...planState,
        receipts: nextReceipts,
        updatedAt: this.nowIso(),
      });
    };

    const launchStep = (step: PlanStep): void => {
      const attemptId = `att_${crypto.randomUUID().slice(0, 12)}`;
      const startedAt = this.nowIso();
      const runningReceipt: ExecutionReceipt = {
        stepId: step.stepId,
        attemptId,
        requestId: planState.requestId,
        hostId: step.hostId,
        status: 'running',
        startedAt,
      };
      stepStatus.set(step.stepId, 'running');
      upsertReceipt(runningReceipt);

      const runnerPromise = (async (): Promise<{ stepId: string; receipt: ExecutionReceipt }> => {
        try {
          if (scopeKind === 'readonly_plan' && (step.readOnly !== true || step.allowWrite !== false)) {
            throw new Error(`只读步骤 ${step.stepId} 权限校验失败。`);
          }

          let outcome: StepExecutionResult;
          if (step.kind === 'background_readonly') {
            outcome = await this.deps.runBackgroundStep({
              plan: planState,
              step,
              attemptId,
              signal,
            });
          } else if (step.kind === 'compute_train') {
            outcome = await this.deps.runComputeStep({
              plan: planState,
              step,
              attemptId,
              signal,
            });
          } else if (isNativeStepKind(step.kind)) {
            outcome = await this.deps.runNativeStep({
              plan: planState,
              step,
              attemptId,
              signal,
            });
          } else {
            outcome = { status: 'completed', output: step.inputSlice ?? step.title };
          }

          const finishedAt = this.nowIso();

          // Never auto-elevate a read-only background step that asks for a tool or repo write.
          if (step.kind === 'background_readonly' && outcome.requestedTool) {
            this.recordFollowUpProposal(planState, step, outcome.requestedTool);
            return {
              stepId: step.stepId,
              receipt: {
                ...runningReceipt,
                status: 'blocked',
                requestedTool: outcome.requestedTool,
                output: outcome.output,
                error:
                  outcome.error ??
                  `后台只读子任务请求工具 "${outcome.requestedTool}"，已阻断自动提权并生成原生后续计划建议。`,
                finishedAt,
              },
            };
          }

          const finalStatus = outcome.status ?? 'completed';
          return {
            stepId: step.stepId,
            receipt: {
              ...runningReceipt,
              status: finalStatus,
              output: outcome.output,
              sessionId: outcome.sessionId,
              externalSessionId: outcome.externalSessionId,
              requestedTool: outcome.requestedTool,
              error: outcome.error,
              finishedAt,
            },
          };
        } catch (err) {
          const finishedAt = this.nowIso();
          const requestedTool =
            typeof err === 'object' && err !== null && 'requestedTool' in err
              ? String((err as { requestedTool: unknown }).requestedTool)
              : undefined;

          if (step.kind === 'background_readonly' && requestedTool) {
            this.recordFollowUpProposal(planState, step, requestedTool);
            return {
              stepId: step.stepId,
              receipt: {
                ...runningReceipt,
                status: 'blocked',
                requestedTool,
                error: err instanceof Error ? err.message : String(err),
                finishedAt,
              },
            };
          }

          const cancelled = signal.aborted;
          return {
            stepId: step.stepId,
            receipt: {
              ...runningReceipt,
              status: cancelled ? 'cancelled' : 'failed',
              error: cancelled
                ? '计划已取消或中止。'
                : err instanceof Error
                  ? err.message
                  : String(err),
              finishedAt,
            },
          };
        }
      })();

      inFlight.set(step.stepId, runnerPromise);
    };

    try {
      while (true) {
        if (signal.aborted || this.activeVersions.get(planId) !== version) {
          break;
        }

        // Cancel any pending steps whose upstream dependency failed/blocked/cancelled.
        let markedBlockedDeps = true;
        while (markedBlockedDeps) {
          markedBlockedDeps = false;
          for (const step of stepsToRun) {
            if (stepStatus.get(step.stepId) !== 'pending') continue;
            const deps = step.dependsOn ?? [];
            const failedDep = deps.find((d) => {
              const ds = stepStatus.get(d);
              return ds && ds !== 'pending' && ds !== 'running' && ds !== 'completed';
            });
            if (failedDep) {
              stepStatus.set(step.stepId, 'cancelled');
              upsertReceipt({
                stepId: step.stepId,
                attemptId: `att_${crypto.randomUUID().slice(0, 12)}`,
                requestId: planState.requestId,
                hostId: step.hostId,
                status: 'cancelled',
                error: `上游依赖步骤 ${failedDep} 未完成，已取消执行。`,
                startedAt: this.nowIso(),
                finishedAt: this.nowIso(),
              });
              markedBlockedDeps = true;
            }
          }
        }

        // Launch ready steps up to bounded concurrency.
        for (const step of stepsToRun) {
          if (signal.aborted || this.activeVersions.get(planId) !== version) break;
          if (inFlight.size >= concurrency) break;
          if (stepStatus.get(step.stepId) !== 'pending') continue;
          const deps = step.dependsOn ?? [];
          const ready = deps.every((d) => stepStatus.get(d) === 'completed');
          if (ready) {
            launchStep(step);
          }
        }

        if (inFlight.size === 0) {
          break;
        }

        const finished = await Promise.race(inFlight.values());
        inFlight.delete(finished.stepId);
        stepStatus.set(finished.stepId, finished.receipt.status);
        upsertReceipt(finished.receipt);
      }

      if (inFlight.size > 0) {
        const settled = await Promise.allSettled(inFlight.values());
        for (const item of settled) {
          if (item.status === 'fulfilled') {
            stepStatus.set(item.value.stepId, item.value.receipt.status);
            upsertReceipt(item.value.receipt);
          }
        }
      }

      if (this.activeVersions.get(planId) !== version) return;

      const latest = this.deps.store.getPlan(planId);
      if (latest?.status === 'cancelled' || runController.signal.aborted) {
        if (latest && latest.status !== 'cancelled') {
          persistAndPublish({
            ...planState,
            status: 'cancelled',
            updatedAt: this.nowIso(),
          });
        }
        return;
      }

      const receipts = planState.receipts;
      const hasNeedsReconcile = receipts.some((r) => r.status === 'needs_reconcile');
      const hasFailureOrBlock = receipts.some(
        (r) => r.status === 'blocked' || r.status === 'failed' || r.status === 'cancelled',
      );
      const finalPlanStatus: ExecutionPlan['status'] = hasNeedsReconcile
        ? 'needs_reconcile'
        : hasFailureOrBlock
          ? 'partial_failed'
          : 'completed';

      persistAndPublish({
        ...planState,
        status: finalPlanStatus,
        updatedAt: this.nowIso(),
      });
    } finally {
      if (this.runControllers.get(planId) === runController) {
        this.runControllers.delete(planId);
      }
    }
  }

  private recordFollowUpProposal(plan: ExecutionPlan, step: PlanStep, requestedTool: string): void {
    const proposals = this.followUpProposals.get(plan.planId) ?? [];
    const proposal: FollowUpNativeProposal = {
      planId: plan.planId,
      stepId: step.stepId,
      requestedTool,
      createdAt: this.nowIso(),
      suggestedInput: {
        requestId: `${plan.requestId}_followup_${step.stepId}`.slice(0, 100),
        goal: `继续处理子任务 "${step.title}" 所需工具 "${requestedTool}"：${step.inputSlice ?? plan.intent}`,
        assistant: step.harness ?? 'codex',
        model: step.model,
        thinking: step.thinking,
        mode: 'native',
        targetHostId: step.hostId,
        targetHarness: step.harness,
        targetCwd: step.cwd,
        accountScope: step.accountScope,
      },
    };
    proposals.push(proposal);
    this.followUpProposals.set(plan.planId, proposals);
  }

  cancelPlan(planId: string): ExecutionPlan {
    const existing = this.deps.store.getPlan(planId);
    if (!existing) {
      throw new Error(`计划不存在: ${planId}`);
    }
    if (
      existing.status === 'completed' ||
      existing.status === 'denied' ||
      existing.status === 'expired' ||
      existing.status === 'cancelled' ||
      existing.status === 'partial_failed'
    ) {
      return existing;
    }

    this.runControllers.get(planId)?.abort();
    this.approvalControllers.get(planId)?.abort();

    const cancelled = this.deps.store.withTransaction(() => {
      const current = this.deps.store.getPlan(planId) ?? existing;
      if (current.approvalId) {
        const apr = this.deps.store.getApproval(current.approvalId);
        if (apr && apr.state === 'pending') {
          this.deps.store.upsertApproval({
            ...apr,
            state: 'expired',
            resolvedAt: this.nowIso(),
          });
        }
      }

      const now = this.nowIso();
      const nextReceipts = current.receipts.map((r) =>
        r.status === 'pending'
          ? { ...r, status: 'cancelled' as const, error: '计划已取消。', finishedAt: now }
          : r,
      );

      const next: ExecutionPlan = {
        ...current,
        status: 'cancelled',
        receipts: nextReceipts,
        updatedAt: now,
      };
      this.deps.store.savePlan(next);
      return next;
    });

    this.deps.publishPlan(cancelled);
    return cancelled;
  }

  prepareWriteback(req: WritebackRequest, opts?: { ttlMs?: number }): ApprovalRequest {
    this.shutdown.signal.throwIfAborted();

    const requestId = typeof req.requestId === 'string' ? req.requestId.trim() : '';
    if (!requestId || !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId)) {
      throw new Error('回写请求缺少有效的 requestId。');
    }
    if (typeof req.editedContent !== 'string' || !req.editedContent.trim()) {
      throw new Error('回写内容 editedContent 不能为空。');
    }

    const contentDigest = sha256Hex(req.editedContent);
    const existingApprovalId = this.writebackByRequestId.get(requestId);
    if (existingApprovalId) {
      const existingState = this.writebacks.get(existingApprovalId);
      const existingApproval = this.deps.store.getApproval(existingApprovalId);
      if (existingState && existingApproval) {
        if (
          existingState.contentDigest !== contentDigest ||
          existingState.request.planId !== req.planId ||
          existingState.request.targetHostId !== req.targetHostId ||
          existingState.request.targetCwd !== req.targetCwd ||
          existingState.request.externalSessionId !== req.externalSessionId
        ) {
          throw new Error(`回写 requestId ${requestId} 已用于另一份回写内容或目标。`);
        }
        return existingApproval;
      }
    }

    const plan = this.deps.store.getPlan(req.planId);
    if (!plan) {
      throw new Error(`找不到关联计划: ${req.planId}`);
    }
    if (!Array.isArray(req.selectedStepIds) || req.selectedStepIds.length === 0) {
      throw new Error('请至少选择一个要回写的子任务结论。');
    }
    const validStepIds = new Set(plan.steps.map((s) => s.stepId));
    for (const sid of req.selectedStepIds) {
      if (!validStepIds.has(sid)) {
        throw new Error(`回写所选步骤不存在于计划 ${req.planId}: ${sid}`);
      }
    }

    const hosts = this.deps.hosts();
    const targetHost = hosts.find((h) => h.hostId === req.targetHostId);
    if (!targetHost || !targetHost.online || targetHost.mode === 'hub-only') {
      throw new Error(`回写目标主机 ${req.targetHostId} 离线或不可用。`);
    }
    const detected = targetHost.harnesses.find((h) => h.kind === req.targetHarness && h.available);
    if (!detected || detected.acp !== true) {
      throw new Error(`回写目标主机 ${req.targetHostId} 的 ${req.targetHarness} 不支持原生会话回写。`);
    }
    if (!isProjectPath(req.targetCwd, targetHost.platform)) {
      throw new Error(`回写目标目录 ${req.targetCwd} 不是有效的绝对路径。`);
    }
    if (req.externalSessionId) {
      const cap = this.resolveCapability(
        targetHost,
        defaultSourceKindForHarness(req.targetHarness),
        'default',
      );
      if (cap && !cap.canContinueSameThread) {
        throw new Error('目标原生会话不支持同线程写入，已阻止回写。');
      }
    }

    const nowMs = this.nowMs();
    const ttlMs = opts?.ttlMs ?? this.deps.defaultPlanTtlMs ?? DEFAULT_PLAN_TTL_MS;
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const sessionKey = req.sessionId ?? req.externalSessionId ?? `${req.planId}_wb`;

    const boundMeta: Record<string, string> = {
      planId: req.planId,
      requestId,
      targetHostId: req.targetHostId,
      targetHarness: req.targetHarness,
      targetCwd: req.targetCwd,
      ...(req.externalSessionId ? { externalSessionId: req.externalSessionId } : {}),
      ...(req.sessionId ? { sessionId: req.sessionId } : {}),
      contentDigest,
      selectedStepIds: JSON.stringify(req.selectedStepIds),
    };

    const { approval, promise } = this.deps.approvals.request({
      sessionId: sessionKey,
      address: {
        hostId: req.targetHostId,
        harness: req.targetHarness,
        sessionId: sessionKey,
      },
      title: `受控回写 · ${req.targetHarness} @ ${targetHost.name}`,
      description: `将选定子任务结论回写至 ${req.targetCwd}${req.externalSessionId ? ` (线程 ${req.externalSessionId})` : ''}`,
      commandOrAction: `writeback @ ${req.targetHostId}:${req.targetCwd} digest=${contentDigest.slice(0, 12)}`,
      risk: 'high',
      diffPreview: req.editedContent,
      signal: this.shutdown.signal,
      scopeKind: 'writeback',
      planDigest: contentDigest,
      planVersion: plan.version,
      expiresAt,
      boundMeta,
    });

    const wbState: WritebackState = {
      approvalId: approval.id,
      request: req,
      contentDigest,
      status: 'awaiting_approval',
      updatedAt: new Date(nowMs).toISOString(),
    };
    this.writebacks.set(approval.id, wbState);
    this.writebackByRequestId.set(requestId, approval.id);

    const wbPromise = promise.then(async ({ decision }) => {
      if (decision === 'deny') {
        const denied: WritebackState = {
          ...wbState,
          status: 'denied',
          updatedAt: this.nowIso(),
        };
        this.writebacks.set(approval.id, denied);
        return denied;
      }

      const check = this.deps.store.withTransaction(() => {
        const currentApproval = this.deps.store.getApproval(approval.id);
        if (!currentApproval) {
          return { ok: false as const, status: 'failed' as const, error: '找不到回写审批记录。' };
        }
        const checkNow = this.nowMs();
        if (currentApproval.expiresAt && checkNow > Date.parse(currentApproval.expiresAt)) {
          this.deps.store.upsertApproval({
            ...currentApproval,
            state: 'expired',
            resolvedAt: new Date(checkNow).toISOString(),
          });
          return { ok: false as const, status: 'expired' as const, error: '回写审批已过期。' };
        }
        if (
          currentApproval.state !== 'approved' ||
          currentApproval.scopeKind !== 'writeback' ||
          currentApproval.planDigest !== contentDigest
        ) {
          return { ok: false as const, status: 'failed' as const, error: '回写审批校验失败或摘要不匹配。' };
        }
        return { ok: true as const };
      });

      if (!check.ok) {
        const failed: WritebackState = {
          ...wbState,
          status: check.status,
          error: check.error,
          updatedAt: this.nowIso(),
        };
        this.writebacks.set(approval.id, failed);
        return failed;
      }

      const dispatched: WritebackState = {
        ...wbState,
        status: 'dispatched',
        updatedAt: this.nowIso(),
      };
      this.writebacks.set(approval.id, dispatched);

      const writebackStep: PlanStep = {
        stepId: `wb_${approval.id}`,
        title: `回写结论至 ${req.targetHarness}`,
        kind: 'writeback',
        hostId: req.targetHostId,
        harness: req.targetHarness,
        cwd: req.targetCwd,
        externalSessionId: req.externalSessionId,
        readOnly: false,
        allowWrite: true,
        inputSlice: req.editedContent,
        estimatedVisibility: 'verified_visible',
        reason: '用户已批准受控回写',
      };

      try {
        const result = await this.deps.runNativeStep({
          plan,
          step: writebackStep,
          attemptId: `att_wb_${crypto.randomUUID().slice(0, 10)}`,
          signal: this.shutdown.signal,
        });
        const doneStatus = result.status === 'failed' ? 'failed' : 'completed';
        const completed: WritebackState = {
          ...dispatched,
          status: doneStatus,
          output: result.output,
          sessionId: result.sessionId ?? req.sessionId,
          externalSessionId: result.externalSessionId ?? req.externalSessionId,
          error: result.error,
          updatedAt: this.nowIso(),
        };
        this.writebacks.set(approval.id, completed);
        return completed;
      } catch (err) {
        const failed: WritebackState = {
          ...dispatched,
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
          updatedAt: this.nowIso(),
        };
        this.writebacks.set(approval.id, failed);
        return failed;
      }
    }, (err) => {
      const currentApproval = this.deps.store.getApproval(approval.id);
      const status: WritebackState['status'] = currentApproval?.state === 'expired' ? 'expired' : 'failed';
      const failed: WritebackState = {
        ...wbState,
        status,
        error: err instanceof Error ? err.message : String(err),
        updatedAt: this.nowIso(),
      };
      this.writebacks.set(approval.id, failed);
      return failed;
    });

    this.writebackPromises.set(approval.id, wbPromise);
    this.track(wbPromise.then(() => undefined, () => undefined));

    return approval;
  }

  getPlan(planId: string): ExecutionPlan | null {
    return this.deps.store.getPlan(planId);
  }

  listPlans(limit = 50): ExecutionPlan[] {
    return this.deps.store.listPlans(limit);
  }

  getFollowUpProposals(planId: string): FollowUpNativeProposal[] {
    return [...(this.followUpProposals.get(planId) ?? [])];
  }

  getWritebackState(approvalId: string): WritebackState | undefined {
    return this.writebacks.get(approvalId);
  }

  waitForWriteback(approvalId: string): Promise<WritebackState> | undefined {
    return this.writebackPromises.get(approvalId);
  }

  recover(): void {
    const now = this.nowIso();
    for (const plan of this.deps.store.listPlans(200)) {
      if (plan.status === 'awaiting_approval' || plan.status === 'approved') {
        if (plan.approvalId) {
          const apr = this.deps.store.getApproval(plan.approvalId);
          if (apr && apr.state === 'pending') {
            this.deps.store.upsertApproval({ ...apr, state: 'expired', resolvedAt: now });
          }
        }
        const expiredPlan: ExecutionPlan = {
          ...plan,
          status: 'expired',
          updatedAt: now,
        };
        this.deps.store.savePlan(expiredPlan);
        this.deps.publishPlan(expiredPlan);
      } else if (plan.status === 'running') {
        const nextReceipts = plan.receipts.map((r) =>
          r.status === 'running' || r.status === 'pending'
            ? {
                ...r,
                status: 'needs_reconcile' as const,
                error: '主控重启，任务状态待核对。',
                finishedAt: now,
              }
            : r,
        );
        const reconcilePlan: ExecutionPlan = {
          ...plan,
          status: 'needs_reconcile',
          receipts: nextReceipts,
          updatedAt: now,
        };
        this.deps.store.savePlan(reconcilePlan);
        this.deps.publishPlan(reconcilePlan);
      }
    }
  }

  private track(task: Promise<void>): void {
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    for (const controller of this.runControllers.values()) {
      controller.abort();
    }
    for (const controller of this.approvalControllers.values()) {
      controller.abort();
    }
    await Promise.allSettled(this.pending);
  }
}

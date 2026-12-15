import crypto from 'node:crypto';
import type {
  ArtifactAttachment,
  CollabStep,
  CollabTask,
  CollabWorkflowPresetInput,
  CreateSessionInput,
  SessionSummary,
} from '@multiharness/protocol';
import type { SqliteStore } from '../store/sqliteStore.js';
import type { ApprovalGate } from './approvalGate.js';
import type { MailboxRouter } from './mailboxRouter.js';

export interface OrchestratorDeps {
  hubHostId: string;
  defaultCwd: string;
  store: SqliteStore;
  mailboxRouter: MailboxRouter;
  approvalGate: ApprovalGate;
  dispatchCreateSession: (input: CreateSessionInput) => Promise<SessionSummary>;
  waitForSessionDone: (sessionId: string, timeoutMs?: number, signal?: AbortSignal) => Promise<SessionSummary | null>;
}

export class CollabOrchestrator {
  private readonly listeners = new Set<(task: CollabTask) => void>();
  private readonly runningPipelines = new Set<Promise<void>>();

  private readonly shutdownController = new AbortController();

  constructor(private readonly deps: OrchestratorDeps) {
    // A legacy CLI pipeline cannot resume its in-memory handoff after a Hub restart.
    const waitingHandoffs = new Set<string>();
    for (const task of deps.store.listTasks(-1)) {
      if (task.status !== 'running' && task.status !== 'awaiting_approval') continue;
      const step = task.steps[task.currentStepIndex];
      if (task.status === 'awaiting_approval' && step?.sessionId) waitingHandoffs.add(step.sessionId);
      this.failTask(task, '调度服务已重启，协作中断。请检查执行主机上的会话后再试。');
    }
    deps.approvalGate.expireOrphans(waitingHandoffs);
  }

  private failTask(task: CollabTask, reason: string): void {
    const step = task.steps[task.currentStepIndex];
    if (step) {
      if (step.status !== 'completed') step.status = 'failed';
      step.summary = reason;
    }
    task.status = 'failed';
    this.emitTask(task);
  }

  onTaskUpdate(listener: (task: CollabTask) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitTask(task: CollabTask): void {
    task.updatedAt = new Date().toISOString();
    this.deps.store.upsertTask(task);
    for (const listener of this.listeners) {
      listener(task);
    }
  }

  async launchPreset(input: CollabWorkflowPresetInput): Promise<CollabTask> {
    this.shutdownController.signal.throwIfAborted();
    const cwd = input.cwd?.trim() || this.deps.defaultCwd;
    const now = new Date().toISOString();
    const roles = ['planner', 'coder', 'reviewer'] as const;
    const steps: CollabStep[] = roles.map((role, stepIndex) => {
      const target = input[role];
      const hostId = target.hostId || this.deps.hubHostId;
      return {
        stepIndex,
        role,
        hostId,
        harness: target.harness,
        remoteAgentId: target.remoteAgentId,
        // Let the target resolve its own default instead of sending the Hub's path.
        cwd: target.cwd?.trim() || input.cwd?.trim() || (hostId === this.deps.hubHostId ? cwd : undefined),
        status: 'pending',
      };
    });

    const task: CollabTask = {
      id: `tsk_${crypto.randomUUID().slice(0, 12)}`,
      title: input.title.trim() || 'Multi-Agent Workflow',
      goal: input.goal,
      cwd,
      useWorktree: input.useWorktree ?? true,
      requireHandoffApproval: Boolean(input.requireHandoffApproval),
      status: 'running',
      currentStepIndex: 0,
      steps,
      createdAt: now,
      updatedAt: now,
    };

    this.emitTask(task);
    const pipeline = this.runPipeline(task).finally(() => {
      this.runningPipelines.delete(pipeline);
    });
    this.runningPipelines.add(pipeline);
    return task;
  }

  private async runPipeline(task: CollabTask): Promise<void> {
    const { signal } = this.shutdownController;
    let previousContext = '';
    let previousArtifacts: Array<Omit<ArtifactAttachment, 'id' | 'sizeBytes'>> = [];
    let previousSender: SessionSummary['address'] | 'human' = 'human';

    try {
      for (let idx = 0; idx < task.steps.length; idx++) {
        signal.throwIfAborted();
        const step = task.steps[idx];
        task.currentStepIndex = idx;
        step.status = 'running';
        this.emitTask(task);

        const rolePrompt = this.buildStepPrompt(task, step, previousContext, previousArtifacts);
        const session = await this.deps.dispatchCreateSession({
          hostId: step.hostId,
          harness: step.harness,
          remoteAgentId: step.remoteAgentId,
          prompt: rolePrompt,
          cwd: step.cwd,
          title: `[${step.role.toUpperCase()}] ${task.title}`,
          useWorktree: task.useWorktree && step.role === 'coder',
          requireApprovalBeforeApply: task.requireHandoffApproval && step.role === 'coder',
          taskId: task.id,
          role: step.role,
        });

        this.checkStepSession(task, step, session);
        step.sessionId = session.sessionId;
        this.emitTask(task);

        if (idx > 0) {
          await this.deps.mailboxRouter.send({
            from: previousSender,
            to: session.address,
            topic: `Handoff -> ${step.role}`,
            payload: previousContext || `接力任务：${task.goal}`,
            artifacts: previousArtifacts,
            taskId: task.id,
            autoDeliver: false,
          });
        }

        const completed = await this.waitForCompletion(task, step, session);

        step.status = 'completed';
        const output = this.readOutput(completed);
        step.summary = output;
        previousSender = completed.address;
        previousContext = [
          `上一阶段（${step.role} / ${completed.harness} @ ${completed.hostId}）输出摘要：`,
          output,
        ].join('\n');

        const nextArtifacts: Array<Omit<ArtifactAttachment, 'id' | 'sizeBytes'>> = [
          {
            name: `${step.role}-handoff.md`,
            kind: 'markdown',
            mimeType: 'text/markdown; charset=utf-8',
            content: `# ${step.role.toUpperCase()} 阶段交付\n\n- Host: \`${completed.hostId}\`\n- Harness: \`${completed.harness}\`\n\n## 摘要\n${output}\n`,
          },
        ];
        if (completed.latestDiff) {
          nextArtifacts.push({
            name: `${step.role}-changes.patch`,
            kind: 'patch',
            mimeType: 'text/x-diff; charset=utf-8',
            content: completed.latestDiff.slice(0, 65536),
          });
        }
        previousArtifacts = nextArtifacts;

        if (task.requireHandoffApproval && idx < task.steps.length - 1) {
          task.status = 'awaiting_approval';
          this.emitTask(task);
          const { promise } = this.deps.approvalGate.request({
            sessionId: completed.sessionId,
            address: completed.address,
            title: `交接审批：${step.role} → ${task.steps[idx + 1].role}`,
            description: `任务「${task.title}」已完成 ${step.role} 阶段（${completed.hostId}），是否将轻量交付物转发至 ${task.steps[idx + 1].hostId} 继续执行？`,
            commandOrAction: `Handoff to ${task.steps[idx + 1].harness} @ ${task.steps[idx + 1].hostId}`,
            risk: 'low',
            diffPreview: completed.latestDiff,
            signal,
          });
          const res = await promise;
          if (res.decision === 'deny') {
            this.failTask(task, '用户拒绝交接，后续步骤已停止。');
            return;
          }
          task.status = 'running';
        }

        this.emitTask(task);
      }

      await this.deps.mailboxRouter.send({
        from: previousSender,
        to: 'human',
        topic: `任务完成：${task.title}`,
        payload: previousContext || '多智能体流水线已全部完成。',
        artifacts: previousArtifacts,
        taskId: task.id,
        autoDeliver: false,
      });

      task.status = 'completed';
      this.emitTask(task);
    } catch (err) {
      this.failTask(task, err instanceof Error ? err.message : String(err));
    }
  }

  private checkStepSession(task: CollabTask, step: CollabStep, session: SessionSummary): void {
    const address = session.address;
    if (session.taskId !== task.id || session.hostId !== step.hostId || session.harness !== step.harness ||
        address.hostId !== step.hostId || address.harness !== step.harness || address.sessionId !== session.sessionId ||
        (step.sessionId && session.sessionId !== step.sessionId) ||
        (step.remoteAgentId && session.remoteAgentId !== step.remoteAgentId)) {
      throw new Error('协作步骤返回了其他任务或会话的结果，已停止交接。');
    }
  }

  private async waitForCompletion(task: CollabTask, step: CollabStep, session: SessionSummary): Promise<SessionSummary> {
    const { signal } = this.shutdownController;
    for (;;) {
      signal.throwIfAborted();
      // The wait timeout is a status checkpoint, never proof that the command exited.
      const current = await this.deps.waitForSessionDone(session.sessionId, undefined, signal);
      signal.throwIfAborted();
      if (!current) throw new Error('执行会话不存在。');
      this.checkStepSession(task, step, current);
      if (current.status === 'completed') return current;
      if (current.status === 'failed' || current.status === 'aborted') {
        throw new Error(current.lastMessagePreview || '执行失败或已中止。');
      }
    }
  }

  private readOutput(session: SessionSummary): string {
    const chunks: string[] = [];
    for (const event of this.deps.store.listSessionEvents(session.sessionId, -1)) {
      if (event.address.hostId !== session.hostId || event.address.harness !== session.harness ||
          event.address.sessionId !== session.sessionId || event.type !== 'chunk') continue;
      if (event.role === 'system' && event.text.startsWith('[Prompt]')) chunks.length = 0;
      if (event.role === 'assistant') chunks.push(event.text);
    }
    return chunks.join('').trim().slice(-16_384) || session.lastMessagePreview || '(无摘要)';
  }

  private buildStepPrompt(
    task: CollabTask,
    step: CollabStep,
    previousContext: string,
    artifacts: Array<Omit<ArtifactAttachment, 'id' | 'sizeBytes'>>,
  ): string {
    const artifactText =
      artifacts.length > 0
        ? `\n附带轻量交付物：\n` +
          artifacts
            .map((a) => `--- ${a.name} (${a.kind}) ---\n${a.content.slice(0, 4000)}`)
            .join('\n\n')
        : '';

    if (step.role === 'planner') {
      return [
        `你担任跨主机 Multi-Agent 协作中的【Planner（架构规划师）】。`,
        `任务目标：${task.goal}`,
        `请拆解清晰的实施步骤、接口契约与验收标准，供下游 Coder（可能位于另一台电脑）直接执行。`,
      ].join('\n');
    }
    if (step.role === 'coder') {
      return [
        `你担任跨主机 Multi-Agent 协作中的【Coder（开发工程师）】。`,
        `总体目标：${task.goal}`,
        previousContext ? `\n${previousContext}` : '',
        artifactText,
        `\n请按照规划完成代码改动并准备清晰的 Diff 与验证结论。`,
      ]
        .filter(Boolean)
        .join('\n');
    }
    return [
      `你担任跨主机 Multi-Agent 协作中的【Reviewer（代码审查员）】。`,
      `总体目标：${task.goal}`,
      previousContext ? `\n${previousContext}` : '',
      artifactText,
      `\n请审查变更正确性、边界条件与风险，并给出最终审查结论。`,
    ]
      .filter(Boolean)
      .join('\n');
  }

  async shutdown(): Promise<void> {
    this.shutdownController.abort();
    await Promise.allSettled(Array.from(this.runningPipelines));
  }
}

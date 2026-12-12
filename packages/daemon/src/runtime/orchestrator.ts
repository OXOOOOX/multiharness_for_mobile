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
  waitForSessionDone: (sessionId: string, timeoutMs?: number) => Promise<SessionSummary | null>;
}

export class CollabOrchestrator {
  private readonly listeners = new Set<(task: CollabTask) => void>();
  private readonly runningPipelines = new Set<Promise<void>>();

  constructor(private readonly deps: OrchestratorDeps) {}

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
    const cwd = input.cwd?.trim() || this.deps.defaultCwd;
    const now = new Date().toISOString();
    const steps: CollabStep[] = [
      {
        stepIndex: 0,
        role: 'planner',
        hostId: input.planner.hostId || this.deps.hubHostId,
        harness: input.planner.harness,
        remoteAgentId: input.planner.remoteAgentId,
        status: 'pending',
      },
      {
        stepIndex: 1,
        role: 'coder',
        hostId: input.coder.hostId || this.deps.hubHostId,
        harness: input.coder.harness,
        remoteAgentId: input.coder.remoteAgentId,
        status: 'pending',
      },
      {
        stepIndex: 2,
        role: 'reviewer',
        hostId: input.reviewer.hostId || this.deps.hubHostId,
        harness: input.reviewer.harness,
        remoteAgentId: input.reviewer.remoteAgentId,
        status: 'pending',
      },
    ];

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
    let previousContext = '';
    let previousArtifacts: Array<Omit<ArtifactAttachment, 'id' | 'sizeBytes'>> = [];
    let previousSender: SessionSummary['address'] | 'human' = 'human';

    try {
      for (let idx = 0; idx < task.steps.length; idx++) {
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
          cwd: task.cwd,
          title: `[${step.role.toUpperCase()}] ${task.title}`,
          useWorktree: task.useWorktree && step.role === 'coder',
          requireApprovalBeforeApply: task.requireHandoffApproval && step.role === 'coder',
          taskId: task.id,
          role: step.role,
        });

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

        const completed = await this.deps.waitForSessionDone(session.sessionId);
        if (!completed || completed.status === 'failed' || completed.status === 'aborted') {
          step.status = 'failed';
          step.summary = completed?.lastMessagePreview || 'Step failed or aborted';
          task.status = 'failed';
          this.emitTask(task);
          return;
        }

        step.status = 'completed';
        step.summary = completed.lastMessagePreview || 'Completed';
        previousSender = completed.address;
        previousContext = [
          `上一阶段（${step.role} / ${completed.harness} @ ${completed.hostId}）输出摘要：`,
          completed.lastMessagePreview || '(无摘要)',
        ].join('\n');

        const nextArtifacts: Array<Omit<ArtifactAttachment, 'id' | 'sizeBytes'>> = [
          {
            name: `${step.role}-handoff.md`,
            kind: 'markdown',
            mimeType: 'text/markdown; charset=utf-8',
            content: `# ${step.role.toUpperCase()} 阶段交付\n\n- Host: \`${completed.hostId}\`\n- Harness: \`${completed.harness}\`\n\n## 摘要\n${completed.lastMessagePreview || '(无)'}\n`,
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
          });
          const res = await promise;
          if (res.decision === 'deny') {
            task.status = 'failed';
            this.emitTask(task);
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
      task.status = 'failed';
      this.emitTask(task);
      void err;
    }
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
    await Promise.allSettled(Array.from(this.runningPipelines));
  }
}

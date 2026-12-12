import crypto from 'node:crypto';
import type { DetectedHarness, SessionEventPayload } from '@multiharness/protocol';
import type {
  AdapterTurnContext,
  AdapterTurnResult,
  HarnessAdapter,
} from './base.js';

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class SimulatorAdapter implements HarnessAdapter {
  readonly kind = 'simulator' as const;
  readonly displayName = 'Simulator (Demo)';

  async detect(): Promise<DetectedHarness> {
    return {
      kind: this.kind,
      displayName: this.displayName,
      available: true,
      version: 'builtin-demo-v1',
      note: '内置仿真模式，用于离线演示流式输出、Diff 审阅、手机端审批门与多智能体协同。',
      capabilities: {
        streamingJson: true,
        resumeSession: true,
        worktreeSupport: true,
        interactiveApproval: true,
        isSimulation: true,
      },
    };
  }

  parseOutputLine(line: string): SessionEventPayload[] {
    return [{ type: 'chunk', role: 'assistant', text: `${line}\n` }];
  }

  async runTurn(ctx: AdapterTurnContext): Promise<AdapterTurnResult> {
    const delayMs = Number(process.env.SIMULATOR_STEP_MS ?? 180);
    const callId = crypto.randomUUID();
    const previewPrompt = ctx.prompt.trim().slice(0, 140);

    const chunks = [
      `[Simulator @ ${ctx.hostId}] 收到任务：${previewPrompt}\n`,
      `正在分析工作区 \`${ctx.cwd}\` 的上下文与依赖关系...\n`,
    ];

    let finalText = '';
    for (const chunk of chunks) {
      await sleep(delayMs, ctx.signal);
      finalText += chunk;
      ctx.emit({ type: 'chunk', role: 'assistant', text: chunk });
    }

    await sleep(delayMs, ctx.signal);
    ctx.emit({
      type: 'tool_call',
      callId,
      toolName: 'inspect_workspace',
      argsPreview: JSON.stringify({ cwd: ctx.cwd, mode: 'read_scan' }),
    });

    await sleep(delayMs, ctx.signal);
    ctx.emit({
      type: 'tool_result',
      callId,
      toolName: 'inspect_workspace',
      ok: true,
      outputPreview: '扫描完成：已定位相关模块并生成候选改动补丁。',
    });

    const sampleDiff = [
      '--- a/src/handler.ts',
      '+++ b/src/handler.ts',
      '@@ -12,4 +12,7 @@',
      ' export async function handleTask(input: string) {',
      '-  return { ok: true };',
      '+  // Added mobile-verified guard & structured trace',
      '+  if (!input.trim()) throw new Error("Empty input");',
      '+  return { ok: true, tracedAt: new Date().toISOString() };',
      ' }',
    ].join('\n');

    ctx.emit({
      type: 'diff',
      summary: '仿真生成候选补丁 src/handler.ts (+3/-1)',
      patch: sampleDiff,
    });

    const needsApproval =
      ctx.requireApprovalBeforeApply || /审批|approve|deploy|delete|修改/i.test(ctx.prompt);

    if (needsApproval) {
      const approvalRes = await ctx.requestApproval({
        title: '确认应用变更并执行验证命令',
        description: 'Simulator 请求将候选补丁应用到工作区并运行测试套件。',
        commandOrAction: 'git apply && npm test',
        risk: 'medium',
        diffPreview: sampleDiff,
      });

      if (approvalRes.decision === 'deny') {
        const denyMsg = `\n[人工审批结果] 已拒绝应用变更${approvalRes.note ? `：${approvalRes.note}` : ''}。\n`;
        finalText += denyMsg;
        ctx.emit({ type: 'chunk', role: 'assistant', text: denyMsg });
        return {
          finalText: finalText.trim(),
          promptTokens: 320,
          completionTokens: 140,
          totalTokens: 460,
        };
      }

      const approveMsg = `\n[人工审批结果] 已放行（${approvalRes.decision}${approvalRes.note ? ` - ${approvalRes.note}` : ''}），补丁与测试均已验证通过。\n`;
      finalText += approveMsg;
      ctx.emit({ type: 'chunk', role: 'assistant', text: approveMsg });
    } else {
      const doneMsg = '\n已完成分析与方案产出（Simulator 演示输出）。\n';
      finalText += doneMsg;
      ctx.emit({ type: 'chunk', role: 'assistant', text: doneMsg });
    }

    return {
      finalText: finalText.trim(),
      promptTokens: 380,
      completionTokens: 210,
      totalTokens: 590,
    };
  }
}

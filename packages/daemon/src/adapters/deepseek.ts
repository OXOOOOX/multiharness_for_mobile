import crypto from 'node:crypto';
import type { DetectedHarness, SessionEventPayload } from '@multiharness/protocol';
import {
  readCliVersion,
  resolveExecutable,
  runStreamingJsonCli,
  type AdapterTurnContext,
  type AdapterTurnResult,
  type HarnessAdapter,
} from './base.js';

export class DeepSeekAdapter implements HarnessAdapter {
  readonly kind = 'deepseek' as const;
  readonly displayName = 'DeepSeek Harness (dsh)';

  async detect(): Promise<DetectedHarness> {
    const bin = await resolveExecutable(['dsh', 'deepseek-harness'], 'DSH_BIN');
    if (!bin) {
      return {
        kind: this.kind,
        displayName: this.displayName,
        available: false,
        note: '未检测到 dsh 命令，可执行 npm i -g @deepseek-ai/dsh 或设置 DSH_BIN。',
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: true,
        },
      };
    }

    const version = await readCliVersion(bin, ['--version']);
    return {
      kind: this.kind,
      displayName: this.displayName,
      available: true,
      binaryPath: bin,
      version,
      capabilities: {
        streamingJson: true,
        resumeSession: true,
        worktreeSupport: false,
        interactiveApproval: true,
      },
    };
  }

  parseOutputLine(line: string): SessionEventPayload[] {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return [{ type: 'chunk', role: 'assistant', text: `${line}\n` }];
    }

    const type = String(raw.type ?? raw.event ?? '');
    const events: SessionEventPayload[] = [];

    if (type === 'delta' || type === 'message' || type === 'assistant' || type === 'text') {
      const content = String(raw.text ?? raw.delta ?? raw.content ?? raw.response ?? '');
      if (content) {
        events.push({
          type: 'chunk',
          role: 'assistant',
          text: type === 'delta' ? content : `${content}\n`,
        });
      }
    } else if (type === 'tool_call' || type === 'tool_use') {
      events.push({
        type: 'tool_call',
        callId: String(raw.callId ?? raw.id ?? crypto.randomUUID()),
        toolName: String(raw.toolName ?? raw.name ?? 'tool'),
        argsPreview: String(
          typeof raw.args === 'string' ? raw.args : JSON.stringify(raw.args ?? raw.input ?? {}),
        ).slice(0, 400),
      });
    } else if (type === 'tool_result') {
      events.push({
        type: 'tool_result',
        callId: String(raw.callId ?? raw.id ?? crypto.randomUUID()),
        toolName: String(raw.toolName ?? raw.name ?? 'tool'),
        ok: raw.ok !== false && !raw.error,
        outputPreview: String(raw.output ?? raw.result ?? raw.error ?? '').slice(0, 1200),
      });
    } else if (type === 'error') {
      events.push({
        type: 'error',
        message: String(raw.message ?? raw.error ?? 'DeepSeek Harness error'),
      });
    }

    return events;
  }

  async runTurn(ctx: AdapterTurnContext): Promise<AdapterTurnResult> {
    const bin = await resolveExecutable(['dsh', 'deepseek-harness'], 'DSH_BIN');
    if (!bin) {
      throw new Error('DeepSeek Harness (dsh) 未安装或不在 PATH 中（可通过 DSH_BIN 指定）。');
    }

    const customArgs = process.env.DSH_HEADLESS_ARGS
      ? process.env.DSH_HEADLESS_ARGS.split(/\s+/).filter(Boolean)
      : ['headless', '--json'];

    const args = [...customArgs];
    if (ctx.externalSessionId) {
      args.push('--session', ctx.externalSessionId);
    }
    if (ctx.model) {
      args.push('--model', ctx.model);
    }

    let finalText = '';
    let promptTokens = 0;
    let completionTokens = 0;

    const { exitCode } = await runStreamingJsonCli({
      binPath: bin,
      args,
      stdinText: ctx.prompt,
      cwd: ctx.cwd,
      signal: ctx.signal,
      onStderr: (text) => {
        ctx.emit({ type: 'chunk', role: 'stderr', text });
      },
      onLine: (line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const sessionId = parsed.sessionId ?? parsed.session_id;
          if (typeof sessionId === 'string' && sessionId) {
            ctx.setExternalSessionId(sessionId);
          }
          const usage = (parsed.usage ?? parsed.stats) as Record<string, unknown> | undefined;
          if (usage && typeof usage === 'object') {
            promptTokens += Number(usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens ?? 0);
            completionTokens += Number(
              usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens ?? 0,
            );
          }
        } catch {
          // Plain text fallback handled below
        }

        const events = this.parseOutputLine(line);
        for (const ev of events) {
          if (ev.type === 'chunk' && ev.role === 'assistant') {
            finalText += ev.text;
          }
          ctx.emit(ev);
        }
      },
    });

    if (exitCode !== 0 && !ctx.signal.aborted) {
      throw new Error(`DeepSeek Harness 退出码 ${exitCode ?? 'unknown'}`);
    }

    return {
      finalText: finalText.trim(),
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
  }
}

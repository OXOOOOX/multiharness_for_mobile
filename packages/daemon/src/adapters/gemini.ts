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

export class GeminiAdapter implements HarnessAdapter {
  readonly kind = 'gemini' as const;
  readonly displayName = 'Gemini CLI';

  async detect(): Promise<DetectedHarness> {
    const bin = await resolveExecutable(['gemini'], 'GEMINI_BIN');
    if (!bin) {
      return {
        kind: this.kind,
        displayName: this.displayName,
        available: false,
        note: '未检测到 gemini 命令，可执行 npm i -g @google/gemini-cli 或设置 GEMINI_BIN。',
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: false,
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
        interactiveApproval: false,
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

    const type = String(raw.type ?? '');
    const events: SessionEventPayload[] = [];

    if (type === 'message') {
      const role = String(raw.role ?? 'assistant');
      const content = String(raw.content ?? raw.text ?? '');
      if (content && role !== 'user') {
        events.push({
          type: 'chunk',
          role: 'assistant',
          text: raw.delta === true ? content : `${content}\n`,
        });
      }
    } else if (type === 'tool_use') {
      events.push({
        type: 'tool_call',
        callId: String(raw.tool_id ?? raw.id ?? crypto.randomUUID()),
        toolName: String(raw.tool_name ?? raw.name ?? 'tool'),
        argsPreview: String(
          typeof raw.parameters === 'string'
            ? raw.parameters
            : JSON.stringify(raw.parameters ?? raw.args ?? {}),
        ).slice(0, 400),
      });
    } else if (type === 'tool_result') {
      events.push({
        type: 'tool_result',
        callId: String(raw.tool_id ?? raw.id ?? crypto.randomUUID()),
        toolName: String(raw.tool_name ?? raw.name ?? 'tool'),
        ok: raw.status !== 'error',
        outputPreview: String(raw.output ?? raw.error ?? '').slice(0, 1200),
      });
    } else if (type === 'error') {
      events.push({
        type: 'error',
        message: String(raw.message ?? raw.severity ?? 'Gemini CLI error'),
      });
    }

    return events;
  }

  async runTurn(ctx: AdapterTurnContext): Promise<AdapterTurnResult> {
    const bin = await resolveExecutable(['gemini'], 'GEMINI_BIN');
    if (!bin) {
      throw new Error('Gemini CLI 未安装或不在 PATH 中（可通过 GEMINI_BIN 指定）。');
    }

    const args = ['--output-format', 'stream-json'];
    if (ctx.externalSessionId) {
      args.push('--resume', ctx.externalSessionId);
    }
    if (ctx.model) {
      args.push('-m', ctx.model);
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
          if (parsed.type === 'init' && typeof parsed.session_id === 'string') {
            ctx.setExternalSessionId(parsed.session_id);
          }
          if (parsed.type === 'result' && parsed.stats && typeof parsed.stats === 'object') {
            const s = parsed.stats as Record<string, unknown>;
            promptTokens += Number(s.input_tokens ?? s.promptTokens ?? 0);
            completionTokens += Number(s.output_tokens ?? s.responseTokens ?? 0);
          }
        } catch {
          // Non-JSON line handled below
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
      throw new Error(`Gemini CLI 退出码 ${exitCode ?? 'unknown'}`);
    }

    return {
      finalText: finalText.trim(),
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
  }
}

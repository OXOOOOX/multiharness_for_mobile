import crypto from 'node:crypto';
import type { DetectedHarness, SessionEventPayload } from '@multiharness/protocol';
import { codexAssistantArgs, codexEnv } from './codexModels.js';
import {
  readCliVersion,
  resolveExecutable,
  runStreamingJsonCli,
  type AdapterTurnContext,
  type AdapterTurnResult,
  type HarnessAdapter,
} from './base.js';

function findCodex() {
  const candidates = ['codex'];
  if (process.platform === 'darwin') {
    candidates.push('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
  }
  return resolveExecutable(candidates, 'CODEX_BIN');
}

export class CodexAdapter implements HarnessAdapter {
  readonly kind = 'codex' as const;
  readonly displayName = 'Codex CLI';

  async detect(): Promise<DetectedHarness> {
    const bin = await findCodex();
    if (!bin) {
      return {
        kind: this.kind,
        displayName: this.displayName,
        available: false,
        note: '未检测到 codex 命令，可执行 npm i -g @openai/codex 安装。',
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: true,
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
        worktreeSupport: true,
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

    if (type === 'item.started') {
      const item = (raw.item ?? {}) as Record<string, unknown>;
      const itemType = String(item.type ?? '');
      if (itemType === 'command_execution' || itemType === 'mcp_tool_call' || itemType === 'function_call') {
        events.push({
          type: 'tool_call',
          callId: String(item.id ?? crypto.randomUUID()),
          toolName: String(item.name ?? itemType),
          argsPreview: String(item.command ?? item.arguments ?? JSON.stringify(item)).slice(0, 400),
        });
      }
    } else if (type === 'item.completed') {
      const item = (raw.item ?? {}) as Record<string, unknown>;
      const itemType = String(item.type ?? '');
      if (itemType === 'agent_message' || itemType === 'assistant_message' || itemType === 'message') {
        const text = String(item.text ?? item.content ?? '');
        if (text) {
          events.push({ type: 'chunk', role: 'assistant', text: `${text}\n` });
        }
      } else if (
        itemType === 'command_execution' ||
        itemType === 'mcp_tool_call' ||
        itemType === 'function_call'
      ) {
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : 0;
        const output = String(item.aggregated_output ?? item.output ?? item.status ?? '').slice(0, 1200);
        events.push({
          type: 'tool_result',
          callId: String(item.id ?? crypto.randomUUID()),
          toolName: String(item.name ?? itemType),
          ok: exitCode === 0,
          outputPreview: output || `exit=${exitCode}`,
        });
      }
    } else if (type === 'turn.failed' || type === 'error') {
      const errObj = (raw.error ?? {}) as Record<string, unknown>;
      const msg = String(raw.message ?? errObj.message ?? 'Codex execution error');
      events.push({ type: 'error', message: msg });
    }

    return events;
  }

  async runTurn(ctx: AdapterTurnContext): Promise<AdapterTurnResult> {
    const bin = await findCodex();
    if (!bin) {
      throw new Error('Codex CLI 未安装或不在 PATH 中（可通过 CODEX_BIN 指定）。');
    }

    const args = ['exec', '--json', '--skip-git-repo-check', '-C', ctx.cwd];
    if (ctx.readOnly) {
      if (ctx.externalSessionId) throw new Error('后台任务不能接续原生会话。');
      args.push('--ephemeral', '--ignore-user-config', '--ignore-rules', '--sandbox', 'read-only');
      for (const feature of ['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent']) {
        args.push('--disable', feature);
      }
      args.push('-c', 'web_search=disabled');
      args.push(...await codexAssistantArgs(bin, ctx.model, ctx.thinking));
    }
    if (ctx.externalSessionId) {
      args.push('resume', ctx.externalSessionId);
    }
    if (!ctx.readOnly && ctx.model) {
      args.push('-m', ctx.model);
    }
    // SessionManager already allocated the requested worktree and passed it as cwd.
    args.push('-');

    let finalText = '';
    let promptTokens = 0;
    let completionTokens = 0;

    const { exitCode } = await runStreamingJsonCli({
      binPath: bin,
      args,
      env: codexEnv(),
      stdinText: ctx.prompt,
      cwd: ctx.cwd,
      signal: ctx.signal,
      onStderr: (text) => {
        ctx.emit({ type: 'chunk', role: 'stderr', text });
      },
      onLine: (line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.type === 'thread.started' && typeof parsed.thread_id === 'string') {
            ctx.setExternalSessionId(parsed.thread_id);
          }
          if (parsed.type === 'turn.completed' && parsed.usage && typeof parsed.usage === 'object') {
            const u = parsed.usage as Record<string, unknown>;
            promptTokens += Number(u.input_tokens ?? 0);
            completionTokens += Number(u.output_tokens ?? 0);
          }
        } catch {
          // Non-JSON line handled below
        }

        const events = this.parseOutputLine(line);
        for (const ev of events) {
          if (ev.type === 'chunk' && ev.role === 'assistant') {
            // Codex may emit progress messages before the actual final answer.
            finalText = ctx.readOnly ? ev.text : finalText + ev.text;
          }
          ctx.emit(ev);
        }
      },
    });

    if (exitCode !== 0 && !ctx.signal.aborted) {
      throw new Error(`Codex CLI 退出码 ${exitCode ?? 'unknown'}`);
    }

    return {
      finalText: finalText.trim(),
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
  }
}

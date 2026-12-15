import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DetectedHarness, SessionEventPayload } from '@multiharness/protocol';
import {
  readCliVersion,
  resolveExecutable,
  runStreamingJsonCli,
  type AdapterTurnContext,
  type AdapterTurnResult,
  type HarnessAdapter,
} from './base.js';
import { localModelProfile, selectedLocalModel } from './deepseekModels.js';
export { localModelProfile } from './deepseekModels.js';

function findDeepSeek() {
  const candidates = ['dsh', 'deepseek-harness'];
  if (process.platform === 'darwin') {
    candidates.push('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh');
  }
  return resolveExecutable(candidates, 'DSH_BIN');
}

function readOnlyPatch(cwd: string, local: boolean, config?: Awaited<ReturnType<typeof selectedLocalModel>>): string {
  const disabled = [
    'session-title-llm', 'agent-instructions', 'skill-filesystem', 'user-questions',
    'tool-plugin-manager', 'tool-working-directory', 'tool-bash', 'tool-pwsh', 'tool-jobs',
    'tool-fs', 'tool-fs-search', 'tool-skill', 'tool-agent-team', 'tool-subagent-control',
    'tool-subagent', 'tool-subagent-fork', 'tool-workflow', 'tool-todo', 'tool-goal', 'tool-web',
  ];
  // A misconfigured local provider must fail rather than using DSH's built-in
  // API-key or account provider from a fresh headless profile.
  if (local) disabled.push('llm-deepseek', 'llm-deepseek-account');
  const file = path.join(cwd, 'text-only.yml');
  fs.writeFileSync(file, JSON.stringify([
    ...disabled.map(id => ({ id, disabled: true })),
    ...(config ? [{ id: 'agent-default-model', config }] : []),
  ]), { flag: 'wx', mode: 0o600 });
  return file;
}

export class DeepSeekAdapter implements HarnessAdapter {
  readonly kind = 'deepseek' as const;
  readonly displayName = 'DeepSeek Harness (dsh)';

  async detect(): Promise<DetectedHarness> {
    const bin = await findDeepSeek();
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
          interactiveApproval: false,
        },
      };
    }

    const version = await readCliVersion(bin, ['--version']);
    let local: ReturnType<typeof localModelProfile>;
    let problem: string | undefined;
    try {
      local = localModelProfile();
    } catch (err) {
      problem = (err as Error).message;
    }
    const available = Boolean(version && !problem && (local || process.env.DSH_HEADLESS_ARGS || process.env.DEEPSEEK_API_KEY));
    return {
      kind: this.kind,
      displayName: this.displayName,
      available,
      defaultModel: local?.model,
      note: !available ? problem || '请配置 DSH_LOCAL_PATCH 指向本地模型配置。' : local ? '已配置本地模型' : undefined,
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

    const type = String(raw.type ?? raw.event ?? '');
    const events: SessionEventPayload[] = [];

    if (type === 'delta' || type === 'message' || type === 'assistant' || type === 'text') {
      const content = String(raw.text ?? raw.delta ?? raw.content ?? raw.response ?? '');
      if (content && raw.role !== 'user') {
        events.push({
          type: 'chunk',
          role: 'assistant',
          text: type === 'delta' || type === 'text' ? content : `${content}\n`,
        });
      }
    } else if (type === 'final') {
      const reason = raw.reason as { kind?: string; error?: { message?: string } } | undefined;
      if (reason?.kind === 'error') {
        events.push({ type: 'error', message: reason.error?.message || 'DeepSeek Harness error' });
      }
    } else if (type === 'tool_call' || type === 'tool_use') {
      events.push({
        type: 'tool_call',
        callId: String(raw.callId ?? raw.id ?? crypto.randomUUID()),
        toolName: String(raw.toolName ?? raw.name ?? raw.tool ?? 'tool'),
        argsPreview: String(
          typeof raw.args === 'string' ? raw.args : JSON.stringify(raw.args ?? raw.input ?? {}),
        ).slice(0, 400),
      });
    } else if (type === 'tool_result') {
      events.push({
        type: 'tool_result',
        callId: String(raw.callId ?? raw.id ?? crypto.randomUUID()),
        toolName: String(raw.toolName ?? raw.name ?? raw.tool ?? 'tool'),
        ok: raw.ok !== false && !raw.error && raw.status !== 'error' && raw.status !== 'failed',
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
    const bin = await findDeepSeek();
    if (!bin) {
      throw new Error('DeepSeek Harness (dsh) 未安装或不在 PATH 中（可通过 DSH_BIN 指定）。');
    }

    const customArgs = process.env.DSH_HEADLESS_ARGS?.trim();
    const args = customArgs ? customArgs.split(/\s+/) : ['headless'];
    const patch = localModelProfile()?.file;
    let env: NodeJS.ProcessEnv | undefined;
    if (ctx.readOnly) {
      if (ctx.externalSessionId) throw new Error('后台任务不能接续原生会话。');
      if (!patch && !process.env.DEEPSEEK_API_KEY && !customArgs) {
        throw new Error('缺少本地模型配置，请设置 DSH_LOCAL_PATCH。');
      }
      // Resolve the provider patch against the real profile above. Only the
      // child gets a private history directory, removed with the temporary cwd.
      env = { ...process.env, DSH_HOME: path.join(ctx.cwd, 'dsh-home'), TMPDIR: ctx.cwd, TEMP: ctx.cwd, TMP: ctx.cwd };
      for (const key of Object.keys(env)) {
        if (/^(MULTIHARNESS_|HARNESS_REMOTE_)/i.test(key) ||
            (patch && /^(DEEPSEEK|OPENAI|ANTHROPIC|GOOGLE|GEMINI|CODEX)_.*(KEY|TOKEN)$/i.test(key))) {
          delete env[key];
        }
      }
      // --patch is a launcher flag and must precede headless options such as --json.
      const profileIndex = args.indexOf('headless');
      if (profileIndex < 0) throw new Error('只读助理需要 DSH headless 启动配置。');
      let insertion = profileIndex + 1;
      while (args[insertion] === '--patch') insertion += 2;
      if (patch) {
        if (!args.includes(patch)) {
          args.splice(insertion, 0, '--patch', patch);
          insertion += 2;
        }
      }
      const selected = await selectedLocalModel(ctx.model, ctx.thinking);
      args.splice(insertion, 0, '--patch', readOnlyPatch(ctx.cwd, Boolean(patch), selected));
      args.push('--permission-mode', 'read-only', '--approval-policy', 'never');
    } else if (patch && !customArgs) {
      args.push('--patch', patch);
    }
    if (!customArgs) args.push('--json');
    if (ctx.externalSessionId) {
      args.push('--session-id', ctx.externalSessionId);
    }
    if (ctx.model && !ctx.readOnly) {
      if (!customArgs) throw new Error('请在 DSH 本地配置中选择模型，headless 不支持 --model。');
      args.push('--model', ctx.model);
    }
    if (!customArgs) args.push('-');

    let finalText = '';
    let finishedText: string | undefined;
    let failure: string | undefined;
    let promptTokens = 0;
    let completionTokens = 0;

    const { exitCode } = await runStreamingJsonCli({
      binPath: bin,
      args,
      stdinText: ctx.prompt,
      cwd: ctx.cwd,
      env,
      signal: ctx.signal,
      onStderr: (text) => {
        ctx.emit({ type: 'chunk', role: 'stderr', text });
      },
      onLine: (line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.type === 'final' && typeof parsed.text === 'string') finishedText = parsed.text;
          const sessionId = parsed.sessionId ?? parsed.session_id;
          if (typeof sessionId === 'string' && sessionId) {
            ctx.setExternalSessionId(sessionId);
          }
          const usage = (parsed.usage ?? parsed.stats) as Record<string, unknown> | undefined;
          if (usage && typeof usage === 'object') {
            promptTokens += Number(usage.inputTokens ?? usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens ?? 0);
            completionTokens += Number(
              usage.outputTokens ?? usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens ?? 0,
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
          if (ev.type === 'error') failure = ev.message;
          ctx.emit(ev);
        }
      },
    });

    if (failure) throw new Error(failure);
    if (exitCode !== 0 && !ctx.signal.aborted) {
      throw new Error(`DeepSeek Harness 退出码 ${exitCode ?? 'unknown'}`);
    }

    return {
      finalText: (finishedText ?? finalText).trim(),
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
    };
  }
}

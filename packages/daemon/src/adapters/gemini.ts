import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssistantModel, DetectedHarness, SessionEventPayload } from '@multiharness/protocol';
import {
  readCliVersion,
  resolveExecutable,
  runStreamingJsonCli,
  type AdapterTurnContext,
  type AdapterTurnResult,
  type HarnessAdapter,
} from './base.js';

function findGemini() {
  const bin = process.platform === 'win32' ? 'gemini.cmd' : 'gemini';
  const scoped = path.join(os.homedir(), '.local', 'share', 'multiharness', 'gemini-cli', 'node_modules', '.bin', bin);
  return resolveExecutable(['gemini', scoped], 'GEMINI_BIN');
}

function configuredAuth(): string | undefined {
  // Antigravity can provide a .gemini directory and OAuth file without a Gemini CLI login.
  try {
    const home = process.env.GEMINI_CLI_HOME || os.homedir();
    const settings = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8'));
    return settings?.security?.auth?.selectedType || settings?.selectedAuthType;
  } catch {
    return undefined;
  }
}

function hasGeminiAuth(): boolean {
  return Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.GOOGLE_GENAI_USE_VERTEXAI
      || process.env.GOOGLE_GENAI_USE_GCA || process.env.GOOGLE_APPLICATION_CREDENTIALS || configuredAuth());
}

// Gemini CLI reports the model IDs available to the signed-in account, but
// not their thinkingLevel options. Budget-only models and Auto stay on the CLI
// default. https://ai.google.dev/gemini-api/docs/generate-content/thinking
function thinkingLevels(model: string): string[] {
  switch (model) {
    case 'gemini-4-neon':
    case 'gemini-4-hydrogen':
      return ['low', 'medium', 'high', 'xhigh'];
    case 'gemini-4-carbon':
    case 'gemini-4-argon':
    case 'gemini-3.8-flash':
    case 'gemini-3.1-pro-preview':
    case 'gemini-3.1-pro-preview-customtools':
      return ['low', 'medium', 'high'];
    case 'gemini-3.6-flash':
    case 'gemini-3.5-flash-lite':
    case 'gemini-3.1-flash-lite':
    case 'gemini-3-flash-preview':
      return ['minimal', 'low', 'medium', 'high'];
    case 'gemini-3-pro-preview':
      return ['low', 'high'];
    default:
      return [];
  }
}

function assistantEnv(cwd: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_BROWSER: 'true' };
  for (const key of Object.keys(env)) {
    if (/^(MULTIHARNESS_|HARNESS_REMOTE_)/i.test(key)) delete env[key];
  }
  // Keep OAuth credentials in place. API-key runs need only an auth method
  // in their temporary Gemini home, never a copy of the key.
  const auth = configuredAuth();
  if (env.GEMINI_API_KEY && (!auth || auth === 'gemini-api-key')) {
    env.GEMINI_CLI_HOME = path.join(cwd, 'gemini-home');
    const settings = path.join(env.GEMINI_CLI_HOME, '.gemini');
    fs.mkdirSync(settings, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({
      security: { auth: { selectedType: 'gemini-api-key' } },
    }), { flag: 'wx', mode: 0o600 });
  }
  return env;
}

export async function discoverGeminiModels(bin: string): Promise<AssistantModel[]> {
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mh-gemini-models-'));
  try {
    let output = '';
    const { exitCode } = await runStreamingJsonCli({
      binPath: bin, args: ['models', '--output-format', 'json'], env: assistantEnv(cwd),
      cwd, stdinText: '', signal: AbortSignal.timeout(5000),
      onLine(line) { if (output.length < 512_000) output += line + '\n'; },
    });
    if (exitCode !== 0) return [];
    const catalog = JSON.parse(output);
    if (!Array.isArray(catalog)) return [];
    const models = new Map<string, AssistantModel>();
    for (const item of catalog) {
      const id = item?.modelId ?? item?.id;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,179}$/.test(id)) continue;
      const label = typeof item.displayName === 'string' ? item.displayName.slice(0, 120) : id;
      models.set(id, { id, label, thinking: thinkingLevels(id), isDefault: id === 'auto' });
    }
    return [...models.values()];
  } catch {
    // Older versions have no JSON catalog. Leave the CLI default usable.
    return [];
  } finally {
    await fs.promises.rm(cwd, { recursive: true, force: true });
  }
}

export class GeminiAdapter implements HarnessAdapter {
  readonly kind = 'gemini' as const;
  readonly displayName = 'Gemini CLI';

  async detect(): Promise<DetectedHarness> {
    const bin = await findGemini();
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
    const available = Boolean(version && hasGeminiAuth());
    return {
      kind: this.kind,
      displayName: this.displayName,
      available,
      note: available ? undefined : '请登录 Gemini CLI 或设置 GEMINI_API_KEY。',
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
    const bin = await findGemini();
    if (!bin) {
      throw new Error('Gemini CLI 未安装或不在 PATH 中（可通过 GEMINI_BIN 指定）。');
    }

    const args = ['--output-format', 'stream-json', '-p', 'Answer the request provided on stdin.'];
    if (ctx.thinking !== undefined && (!ctx.readOnly || !ctx.model || !thinkingLevels(ctx.model).includes(ctx.thinking))) {
      throw new Error('此 Gemini 助理模型不支持所选思考强度。');
    }
    const env = ctx.readOnly ? assistantEnv(ctx.cwd) : { ...process.env, NO_BROWSER: 'true' };
    if (ctx.readOnly) {
      if (ctx.externalSessionId) throw new Error('后台任务不能接续原生会话。');
      // --skip-trust alone is applied after settings are loaded. Trust only
      // this newly created empty planner directory in this child process.
      env.GEMINI_CLI_TRUST_WORKSPACE = 'true';
      const settings = path.join(ctx.cwd, '.gemini');
      fs.mkdirSync(settings, { mode: 0o700 });
      fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({
        hooksConfig: { enabled: false }, general: { enableAutoUpdate: false, enableAutoMemory: false },
        modelConfigs: ctx.thinking ? {
          customOverrides: [{
            match: { model: ctx.model },
            modelConfig: { generateContentConfig: { thinkingConfig: { thinkingLevel: ctx.thinking.toUpperCase() } } },
          }],
        } : undefined,
      }), { flag: 'wx' });
      const policy = path.join(ctx.cwd, 'no-tools.toml');
      fs.writeFileSync(policy, '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n', { flag: 'wx' });
      args.push('--skip-trust', '--approval-mode', 'plan', '--admin-policy', policy);
    }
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
      env,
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
            promptTokens += Number(s.input_tokens ?? s.promptTokens ?? s.input ?? 0);
            completionTokens += Number(s.output_tokens ?? s.responseTokens ?? s.output ?? 0);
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

    if (exitCode === 41) throw new Error('请登录 Gemini CLI 或设置 GEMINI_API_KEY。');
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

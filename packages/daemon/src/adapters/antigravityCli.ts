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

const EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const EFFORT_RANK = new Map<string, number>(EFFORT_ORDER.map((e, i) => [e, i]));
const VALID_EFFORTS = new Set<string>(EFFORT_ORDER);
const ID_EFFORT_SUFFIX_RE = /^(.+)-(none|low|medium|high|xhigh|max)$/i;
const LABEL_EFFORT_SUFFIX_RE = /^(.+?)\s*\((none|low|medium|high|xhigh|max)\)\s*$/i;

export interface AntigravityModelCatalog {
  models: AssistantModel[];
  /** baseModelId -> Map<effort, concreteAgyModelId> */
  variants: Map<string, Map<string, string>>;
  /** baseModelId -> default effort */
  defaults: Map<string, string>;
}

let latestCatalog: AntigravityModelCatalog = {
  models: [],
  variants: new Map(),
  defaults: new Map(),
};

export function findAgy(): Promise<string | null> {
  const candidates =
    process.platform === 'win32'
      ? [
          'agy.exe',
          path.join(
            process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
            'agy',
            'bin',
            'agy.exe',
          ),
        ]
      : ['agy', path.join(os.homedir(), '.local', 'bin', 'agy')];
  return resolveExecutable(candidates, 'AGY_BIN');
}

function hasAntigravityAuth(): boolean {
  const home = os.homedir();
  return (
    fs.existsSync(path.join(home, '.gemini', 'antigravity-cli', 'jetski_state.pbtxt')) ||
    fs.existsSync(path.join(home, '.gemini', 'antigravity', 'antigravity_state.pbtxt'))
  );
}

function assistantEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_BROWSER: 'true' };
  for (const key of Object.keys(env)) {
    if (/^(MULTIHARNESS_|HARNESS_REMOTE_)/i.test(key)) delete env[key];
  }
  return env;
}

export function parseAntigravityModelCatalog(output: string): AntigravityModelCatalog {
  const entries = new Map<
    string,
    | { kind: 'standalone'; model: AssistantModel }
    | {
        kind: 'grouped';
        id: string;
        label: string;
        firstEffort: string;
        efforts: Map<string, string>;
      }
  >();

  for (const rawLine of output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line) || /^error:/i.test(line)) continue;
    const match = line.match(/^([a-zA-Z0-9][a-zA-Z0-9._:/-]{0,179})(?:\t|\s{2,})(.+)$/);
    if (!match) continue;
    const rawId = match[1];
    const rawLabel = match[2].trim().slice(0, 120) || rawId;

    const idMatch = rawId.match(ID_EFFORT_SUFFIX_RE);
    const labelMatch = rawLabel.match(LABEL_EFFORT_SUFFIX_RE);
    const isVariant =
      Boolean(idMatch) &&
      ((Boolean(labelMatch) && labelMatch![2].toLowerCase() === idMatch![2].toLowerCase()) ||
        rawLabel === rawId);

    if (isVariant && idMatch) {
      const baseId = idMatch[1];
      const effort = idMatch[2].toLowerCase();
      const baseLabel = (labelMatch ? labelMatch[1].trim() : baseId).slice(0, 120) || baseId;
      const existing = entries.get(baseId);
      if (existing && existing.kind === 'grouped') {
        existing.efforts.set(effort, rawId);
      } else {
        entries.set(baseId, {
          kind: 'grouped',
          id: baseId,
          label: baseLabel,
          firstEffort: effort,
          efforts: new Map([[effort, rawId]]),
        });
      }
    } else {
      entries.set(rawId, {
        kind: 'standalone',
        model: { id: rawId, label: rawLabel, thinking: [], isDefault: false },
      });
    }
  }

  const models: AssistantModel[] = [];
  const variants = new Map<string, Map<string, string>>();
  const defaults = new Map<string, string>();

  for (const entry of entries.values()) {
    if (entry.kind === 'standalone') {
      models.push(entry.model);
      continue;
    }
    const thinking = [...entry.efforts.keys()].sort(
      (a, b) => (EFFORT_RANK.get(a) ?? 999) - (EFFORT_RANK.get(b) ?? 999),
    );
    const defaultThinking =
      entry.firstEffort !== 'low'
        ? entry.firstEffort
        : thinking.includes('medium')
          ? 'medium'
          : entry.firstEffort;
    variants.set(entry.id, entry.efforts);
    defaults.set(entry.id, defaultThinking);
    models.push({
      id: entry.id,
      label: entry.label,
      thinking,
      defaultThinking,
      isDefault: false,
    });
  }

  return { models, variants, defaults };
}

export function parseAntigravityModels(output: string): AssistantModel[] {
  return parseAntigravityModelCatalog(output).models;
}

export function resolveAntigravityModelArgs(
  model?: string,
  thinking?: string,
  catalog: AntigravityModelCatalog = latestCatalog,
): { model?: string; effort?: string } {
  const effort = thinking?.trim().toLowerCase() || undefined;
  if (!model) return { model: undefined, effort };

  if (catalog.variants.has(model)) {
    const variants = catalog.variants.get(model)!;
    const chosen = effort ?? catalog.defaults.get(model);
    if (chosen && variants.has(chosen)) {
      return { model: variants.get(chosen)!, effort: chosen };
    }
    if (chosen) {
      return { model: `${model}-${chosen}`, effort: chosen };
    }
    return { model, effort: undefined };
  }

  const idMatch = model.match(ID_EFFORT_SUFFIX_RE);
  if (idMatch) {
    const baseId = idMatch[1];
    const existingEffort = idMatch[2].toLowerCase();
    if (effort && effort !== existingEffort) {
      const assembled = catalog.variants.get(baseId)?.get(effort) ?? `${baseId}-${effort}`;
      return { model: assembled, effort };
    }
    return { model, effort };
  }

  if (effort) {
    return { model: `${model}-${effort}`, effort };
  }
  return { model, effort: undefined };
}

export async function discoverAntigravityModels(bin: string): Promise<AssistantModel[]> {
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mh-agy-models-'));
  try {
    let output = '';
    const { exitCode } = await runStreamingJsonCli({
      binPath: bin,
      args: ['models'],
      env: assistantEnv(),
      cwd,
      stdinText: '',
      signal: AbortSignal.timeout(20_000),
      onLine(line) {
        if (output.length < 512_000) output += line + '\n';
      },
    });
    if (exitCode !== 0) return [];
    const catalog = parseAntigravityModelCatalog(output);
    latestCatalog = catalog;
    return catalog.models;
  } catch {
    return [];
  } finally {
    await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}

export class AntigravityCliAdapter implements HarnessAdapter {
  readonly kind = 'antigravity' as const;
  readonly displayName = 'Antigravity CLI';

  async detect(): Promise<DetectedHarness> {
    const bin = await findAgy();
    if (!bin) {
      return {
        kind: this.kind,
        displayName: this.displayName,
        available: false,
        note: '未检测到 agy 命令，请安装 Antigravity CLI 或设置 AGY_BIN。',
        capabilities: {
          streamingJson: true,
          resumeSession: true,
          worktreeSupport: false,
          interactiveApproval: false,
        },
      };
    }

    const version = await readCliVersion(bin, ['--version']);
    const available = Boolean(version && hasAntigravityAuth());
    return {
      kind: this.kind,
      displayName: this.displayName,
      available,
      note: available ? undefined : '请先登录 Antigravity App 或 Antigravity CLI（agy）后再使用。',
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

    const event = String(raw.event ?? '');
    const events: SessionEventPayload[] = [];

    if (event === 'step_update' && raw.step_update && typeof raw.step_update === 'object') {
      const step = raw.step_update as Record<string, unknown>;
      const stepType = String(step.step_type ?? '');
      const state = String(step.state ?? '');
      if (stepType === 'agent_response') {
        const delta = typeof step.text_delta === 'string' ? step.text_delta : '';
        if (delta) {
          events.push({ type: 'chunk', role: 'assistant', text: delta });
        }
      } else if (stepType === 'tool') {
        const info = (step.tool_info && typeof step.tool_info === 'object'
          ? step.tool_info
          : {}) as Record<string, unknown>;
        const toolName = String(step.tool_name ?? info.name ?? 'tool');
        const callId = String(step.tool_call_id ?? step.step_index ?? crypto.randomUUID());
        if (state === 'ACTIVE') {
          events.push({
            type: 'tool_call',
            callId,
            toolName,
            argsPreview: String(
              typeof info.parameters === 'string'
                ? info.parameters
                : JSON.stringify(info.parameters ?? {}),
            ).slice(0, 400),
          });
        } else if (state === 'DONE') {
          const hasError = Boolean(info.error);
          events.push({
            type: 'tool_result',
            callId,
            toolName,
            ok: !hasError,
            outputPreview: String(info.error ?? info.output ?? '').slice(0, 1200),
          });
        }
      }
    } else if (event === 'result' && raw.result && typeof raw.result === 'object') {
      const res = raw.result as Record<string, unknown>;
      const status = String(res.status ?? '');
      if (status && status !== 'SUCCESS' && status !== 'RUNNING' && status !== 'WAITING') {
        events.push({
          type: 'error',
          message: String(res.error ?? `Antigravity CLI status: ${status}`),
        });
      }
    }

    return events;
  }

  async runTurn(ctx: AdapterTurnContext): Promise<AdapterTurnResult> {
    const bin = await findAgy();
    if (!bin) {
      throw new Error('Antigravity CLI 未安装或不在 PATH 中（可通过 AGY_BIN 指定）。');
    }

    if (ctx.thinking !== undefined && !VALID_EFFORTS.has(ctx.thinking)) {
      throw new Error('此 Antigravity CLI 助理不支持所选思考强度。');
    }

    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (ctx.readOnly) {
      if (ctx.externalSessionId) throw new Error('后台任务不能接续原生会话。');
      args.push('--sandbox', '--disable-slash-commands', '--no-server');
    } else if (ctx.externalSessionId) {
      args.push('--conversation', ctx.externalSessionId);
    }
    const resolved = resolveAntigravityModelArgs(ctx.model, ctx.thinking);
    if (resolved.model) {
      args.push('--model', resolved.model);
    }
    if (resolved.effort && VALID_EFFORTS.has(resolved.effort)) {
      args.push('--effort', resolved.effort);
    }

    // Prompts travel exclusively over stdin as NDJSON, never in process argv.
    const stdinText = `${JSON.stringify({ event: 'user', message: { content: ctx.prompt } })}\n`;
    const env = ctx.readOnly ? assistantEnv() : { ...process.env, NO_BROWSER: 'true' };

    let finalText = '';
    let fallbackResponse = '';
    let resultError: string | undefined;
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;

    const { exitCode } = await runStreamingJsonCli({
      binPath: bin,
      args,
      stdinText,
      cwd: ctx.cwd,
      signal: ctx.signal,
      env,
      onStderr: (text) => {
        ctx.emit({ type: 'chunk', role: 'stderr', text });
      },
      onLine: (line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.event === 'init' && typeof parsed.conversation_id === 'string') {
            ctx.setExternalSessionId(parsed.conversation_id);
          } else if (parsed.event === 'result' && parsed.result && typeof parsed.result === 'object') {
            const res = parsed.result as Record<string, unknown>;
            if (typeof res.conversation_id === 'string') {
              ctx.setExternalSessionId(res.conversation_id);
            }
            if (typeof res.response === 'string') {
              fallbackResponse = res.response;
            }
            const status = String(res.status ?? '');
            if (status && status !== 'SUCCESS' && status !== 'RUNNING' && status !== 'WAITING') {
              resultError = String(res.error ?? `Antigravity CLI status: ${status}`);
            }
            if (res.usage && typeof res.usage === 'object') {
              const u = res.usage as Record<string, unknown>;
              promptTokens = Number(u.input_tokens ?? promptTokens);
              completionTokens = Number(u.output_tokens ?? completionTokens);
              totalTokens = Number(u.total_tokens ?? promptTokens + completionTokens);
            }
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

    if (resultError && !ctx.signal.aborted) {
      throw new Error(resultError);
    }
    if (exitCode !== 0 && !ctx.signal.aborted) {
      throw new Error(`Antigravity CLI 退出码 ${exitCode ?? 'unknown'}`);
    }

    const resolvedText = (finalText || fallbackResponse).trim();
    return {
      finalText: resolvedText,
      promptTokens,
      completionTokens,
      totalTokens: totalTokens || promptTokens + completionTokens,
    };
  }
}

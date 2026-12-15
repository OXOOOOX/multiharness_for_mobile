import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantModel } from '@multiharness/protocol';
import { spawnCliProcess } from './base.js';

const modelId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
// Codex also lists task modes (ultra delegates, persistent runs continuously).
// A one-shot planner with subagents disabled can't use those as effort levels.
const effortIds = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function codexEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(MULTIHARNESS_|HARNESS_REMOTE_|CODEX_THREAD_ID$|CODEX_INTERNAL_)/i.test(key)) delete env[key];
  }
  return env;
}

// Share only picker metadata. The CLI cache also contains account identity,
// model instructions and private fields which must never enter a snapshot.
function picker(rows: unknown, source: 'cache' | 'server'): AssistantModel[] {
  if (!Array.isArray(rows) || rows.length > 1000) return [];
  const cached = source === 'cache';
  const priority = (row: any) => Number.isSafeInteger(row?.priority) ? row.priority : Infinity;
  if (cached) rows.sort((a, b) => priority(a) - priority(b));
  const models = new Map<string, AssistantModel>();
  let preferred: AssistantModel | undefined;
  for (const row of rows) {
    if (!row || (cached ? row.visibility !== 'list' || row.supported_in_api === false : row.hidden)) continue;
    const id = cached ? row.slug : row.model ?? row.id;
    if (typeof id !== 'string' || !modelId.test(id) || models.has(id)) continue;
    const model: AssistantModel = { id, thinking: [] };
    const label = cached ? row.display_name : row.displayName;
    if (typeof label === 'string' && label.length <= 128 && !/[\x00-\x1f\x7f]/.test(label) && label.trim()) {
      model.label = label.trim();
    }
    const levels = cached ? row.supported_reasoning_levels : row.supportedReasoningEfforts;
    if (Array.isArray(levels)) {
      for (const level of levels) {
        const effort = cached ? level?.effort : level?.reasoningEffort;
        if (effortIds.has(effort) && !model.thinking.includes(effort)) model.thinking.push(effort);
      }
    }
    const defaultEffort = cached ? row.default_reasoning_level : row.defaultReasoningEffort;
    if (model.thinking.includes(defaultEffort)) model.defaultThinking = defaultEffort;
    if (!cached && row.isDefault === true) preferred ??= model;
    models.set(id, model);
  }
  const result = [...models.values()];
  if (result.length) (preferred ?? result[0]).isDefault = true;
  return result;
}

async function readCache(home: string): Promise<AssistantModel[]> {
  try {
    const file = await open(join(home, 'models_cache.json'), constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return [];
      return picker(JSON.parse(await file.readFile('utf8'))?.models, 'cache');
    } finally {
      await file.close();
    }
  } catch {
    return [];
  }
}

// On first use there may not be a cache. Query only model/list, never create a
// thread or send a prompt. The planner ignores custom user provider settings.
function listFromServer(bin: string): Promise<AssistantModel[]> {
  return new Promise<AssistantModel[]>(resolve => {
    const child = spawnCliProcess(bin, ['app-server', '--stdio', '--disable', 'apps',
      '--disable', 'plugins', '--disable', 'hooks'], tmpdir(), codexEnv());
    let finished = false;
    const timeout = setTimeout(() => finish(), 1800);
    function finish(models: AssistantModel[] = []) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      child.stdin!.end();
      // Closing stdin normally shuts down the server. Bound broken wrappers too.
      const kill = setTimeout(() => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        if (process.platform === 'win32') {
          execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true },
            err => { if (err) child.kill(); });
        } else child.kill('SIGKILL');
      }, 300).unref();
      child.once('exit', () => clearTimeout(kill));
      resolve(models);
    }
    const send = (msg: object) => child.stdin!.write(JSON.stringify(msg) + '\n');
    let buffer = '';
    let initialized = false;
    child.on('error', () => finish()).on('close', () => finish());
    child.stderr!.on('error', () => finish()).resume();
    child.stdin!.on('error', () => finish());
    child.stdout!.on('error', () => finish()).setEncoding('utf8').on('data', (chunk: string) => {
      if (finished) return;
      buffer += chunk;
      if (buffer.length > 2 * 1024 * 1024) return finish();
      try {
        for (;;) {
          const end = buffer.indexOf('\n');
          if (end === -1) break;
          const msg = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (msg.method) continue;
          if (msg.error) return finish();
          if (msg.id === 1 && msg.result && !initialized) {
            initialized = true;
            send({ method: 'initialized' });
            send({ id: 2, method: 'model/list', params: { limit: 1000, includeHidden: false, modelProvider: 'openai' } });
          } else if (msg.id === 2 && initialized) {
            return finish(picker(msg.result?.data, 'server'));
          }
        }
      } catch {
        finish();
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'multiharness', version: '0.1.0' } } });
  });
}

// Share even unsuccessful probes across UI refreshes and concurrent turns.
// A newly written CLI cache always takes precedence over an older probe.
let fallback: { bin: string; home: string; until: number; models: Promise<AssistantModel[]> } | undefined;
export async function discoverCodexModels(bin: string): Promise<AssistantModel[]> {
  if (!bin) return [];
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  const cached = await readCache(home);
  if (cached.length) return cached;
  if (!fallback || fallback.bin !== bin || fallback.home !== home || Date.now() >= fallback.until) {
    fallback = { bin, home, until: Date.now() + 300_000, models: listFromServer(bin).catch(() => []) };
  }
  return fallback.models;
}

export async function codexAssistantArgs(bin: string, model?: string, thinking?: string): Promise<string[]> {
  if (model === undefined && thinking === undefined) return [];
  if (typeof model !== 'string' || !modelId.test(model)) throw new Error('请选择有效的 Codex 模型。');
  const selected = (await discoverCodexModels(bin)).find(item => item.id === model);
  if (!selected) throw new Error('本机 Codex 模型列表已变化，请刷新后重新选择。');
  if (thinking === undefined) return ['-m', model];
  if (!selected.thinking.includes(thinking)) throw new Error('该 Codex 模型不支持所选推理强度。');
  return ['-m', model, '-c', 'model_reasoning_effort=' + thinking];
}

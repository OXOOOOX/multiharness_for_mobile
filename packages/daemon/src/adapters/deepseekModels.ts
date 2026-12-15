import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import type { AssistantModel } from '@multiharness/protocol';

interface Provider {
  baseURL: string;
  models?: { id: string; name?: string; reasoningEfforts?: Record<string, string> }[];
  compat?: { supportsReasoningEffort?: boolean };
  reasoning?: string;
}

interface Profile {
  file: string;
  provider: string;
  model: string;
  effort?: string;
  providers: Record<string, Provider>;
}

function localEndpoint(value: string) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || !['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return;
  return url;
}

// Once a profile is present, never fall through to the official API on an
// unreadable, non-local or ambiguous default. Keep YAML and headers off the wire.
function profile(): Profile | undefined {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const file = process.env.DSH_LOCAL_PATCH ? path.resolve(process.env.DSH_LOCAL_PATCH)
    : path.join(home, 'profiles', 'desktop', 'cordis.patch.yml');
  try {
    if (!process.env.DSH_LOCAL_PATCH && !fs.statSync(file, { throwIfNoEntry: false })) return;
    const entries = parse(fs.readFileSync(file, 'utf8'), { logLevel: 'silent' });
    const { provider, model, reasoningEffort } = entries.find((e: any) => e?.id === 'agent-default-model').config;
    const providers = entries.find((e: any) => e?.id === 'llm-pi-ai').config.providers;
    if (typeof provider === 'string' && provider && typeof model === 'string' && model &&
        Object.hasOwn(providers, provider) && localEndpoint(providers[provider].baseURL)) {
      return { file, provider, model, providers, effort: reasoningEffort };
    }
  } catch {
    // Parser errors can contain credentials.
  }
  throw new Error('无法确认 DeepSeek 本地模型地址，请检查 DSH_LOCAL_PATCH。');
}

export function localModelProfile() {
  const local = profile();
  if (!local) return;
  const { file, provider, model } = local;
  return { file, provider, model };
}

interface ServedModel {
  id: string;
  reasoning?: { efforts?: string[]; default?: string; thinks?: boolean };
}

// Probe only explicitly configured loopback providers. A service that lacks a
// model-list API (or needs authorization) can still use its configured models.
async function servedModels(url: URL): Promise<ServedModel[] | 'offline' | undefined> {
  const target = new URL(url.origin + url.pathname.replace(/\/$/, '') + '/models');
  let response: Response;
  try {
    response = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(1400) });
  } catch {
    return 'offline';
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return response.status >= 500 ? 'offline' : undefined;
  }
  try {
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > 1_048_576) return;
      chunks.push(chunk);
    }
    const list = JSON.parse(Buffer.concat(chunks).toString())?.data;
    if (Array.isArray(list)) return list.filter(row => typeof row?.id === 'string');
  } catch {
    // Some local providers serve an HTML settings page here.
  }
}

const validId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && id.length <= 512 && id.trim() === id && !/[\x00-\x1f\x7f]/.test(id);

async function catalog(p: Profile) {
  const entries = Object.entries(p.providers).sort(([a], [b]) => Number(b === p.provider) - Number(a === p.provider));
  const groups = await Promise.all(entries.map(async ([provider, route]) => {
    const url = route && localEndpoint(route.baseURL);
    if (!url) return [];
    const models = Array.isArray(route.models) ? [...route.models] : [];
    if (provider === p.provider && !models.some(m => m?.id === p.model)) models.unshift({ id: p.model });
    if (!models.length) return [];
    const served = await servedModels(url);
    return models.filter(m => validId(m?.id)).map(m => {
      const match = Array.isArray(served) ? served.find(item => item.id === m.id) : undefined;
      const isDefault = p.provider === provider && m.id === p.model;
      const available = served === 'offline' ? false : served ? Boolean(match) : undefined;
      const efforts = match?.reasoning?.efforts;
      // DSH maps keys (off, low, ...) to provider-specific wire values (none, low, ...).
      const thinking = route.compat?.supportsReasoningEffort === false ? [] :
        Object.entries(m.reasoningEfforts ?? {}).filter(([key, value]) =>
          /^[a-z][a-z0-9_-]{0,31}$/.test(key) && typeof value === 'string' &&
          (key === 'off' || (match?.reasoning?.thinks !== false &&
            (!Array.isArray(efforts) || efforts.includes(value) || efforts.includes(key)))))
          .map(([key]) => key);
      const defaultThinking = [isDefault && p.effort, match?.reasoning?.default, route.reasoning]
        .find((v): v is string => typeof v === 'string' && thinking.includes(v));
      const model: AssistantModel = {
        id: m.id, label: validId(m.name) ? m.name : undefined, isDefault, available, thinking, defaultThinking,
      };
      return { model, provider };
    });
  }));
  const byId = new Map<string, { model: AssistantModel; provider: string }>();
  for (const item of groups.flat()) {
    if (item.model.isDefault || !byId.has(item.model.id)) byId.set(item.model.id, item);
  }
  return byId;
}

export async function discoverDeepSeekModels(): Promise<AssistantModel[]> {
  const p = profile();
  return p ? [...(await catalog(p)).values()].map(row => row.model) : [];
}

export async function selectedLocalModel(model?: string, thinking?: string) {
  if (!model && !thinking) return;
  const p = profile();
  const choice = model && p && (await catalog(p)).get(model);
  if (!choice || choice.model.available === false) throw new Error('本地模型已离线或配置已变化，请重新选择。');
  if (thinking && !choice.model.thinking.includes(thinking)) throw new Error('此本地模型不支持所选的 Thinking 档位。');
  return { provider: choice.provider, model: choice.model.id, reasoningEffort: thinking ?? choice.model.defaultThinking };
}

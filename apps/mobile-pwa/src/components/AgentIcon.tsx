import { Bot } from 'lucide-react';
import antigravity from '@lobehub/icons-static-svg/icons/antigravity-color.svg';
import claude from '@lobehub/icons-static-svg/icons/claude-color.svg';
import claudecode from '@lobehub/icons-static-svg/icons/claudecode-color.svg';
import codex from '@lobehub/icons-static-svg/icons/codex-color.svg';
import deepseek from '@lobehub/icons-static-svg/icons/deepseek-color.svg';
import gemini from '@lobehub/icons-static-svg/icons/gemini-color.svg';
import geminicli from '@lobehub/icons-static-svg/icons/geminicli-color.svg';
import gemma from '@lobehub/icons-static-svg/icons/gemma-color.svg';
import qwen from '@lobehub/icons-static-svg/icons/qwen-color.svg';
import llama from '@lobehub/icons-static-svg/icons/meta-color.svg';
import mistral from '@lobehub/icons-static-svg/icons/mistral-color.svg';
import glm from '@lobehub/icons-static-svg/icons/zhipu-color.svg';
import kimi from '@lobehub/icons-static-svg/icons/kimi-color.svg';
import openai from '@lobehub/icons-static-svg/icons/openai.svg';
import grok from '@lobehub/icons-static-svg/icons/grok.svg';
import opencode from '@lobehub/icons-static-svg/icons/opencode.svg';

const orcaSvg =
  "data:image/svg+xml,%3csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none'%3e%3crect width='24' height='24' rx='6' fill='%23182338'/%3e%3cpath d='M5 14.5C7 10.5 11.5 8 16.5 8.5C14.5 10.5 14 12.5 15.5 14.5C13 14.5 11 15.5 9.5 17C8 15.5 6.5 15 5 14.5Z' fill='%2338bdf8'/%3e%3ccircle cx='14.5' cy='10.8' r='1.1' fill='%23ffffff'/%3e%3c/svg%3e";

const icons = {
  antigravity,
  orca: orcaSvg,
  claudecode,
  claude,
  codex,
  deepseek,
  geminicli,
  gemini,
  gemma,
  qwen,
  llama,
  mistral,
  glm,
  kimi,
  openai,
  grok,
  opencode,
};
type Brand = keyof typeof icons;

// Only match against bundled assets. Never treat a model ID as an image URL.
function matchBrand(name: string): Brand | undefined {
  const id = name.toLowerCase();
  if (id.includes('antigravity') || id.includes('agy')) return 'antigravity';
  if (id.includes('orca')) return 'orca';
  if (id.includes('claude_code') || id.includes('claude-code') || id.includes('claudecode')) return 'claudecode';
  if (id.includes('claude') || id.includes('anthropic')) return 'claude';
  if (id.includes('codex')) return 'codex';
  if (id.includes('gemini_cli') || id.includes('gemini-cli') || id.includes('geminicli')) return 'geminicli';
  if (id.includes('gemini')) return 'gemini';
  if (id.includes('deepseek') || id === 'dsh' || id.includes('dsh')) return 'deepseek';
  if (id.includes('qwen') || id.includes('qwq')) return 'qwen';
  if (id.includes('gemma')) return 'gemma';
  if (id.includes('llama')) return 'llama';
  if (id.includes('mistral') || id.includes('mixtral')) return 'mistral';
  if (id.includes('glm') || id.includes('zhipu')) return 'glm';
  if (id.includes('kimi') || id.includes('moonshot')) return 'kimi';
  if (id.includes('opencode')) return 'opencode';
  if (id.includes('grok')) return 'grok';
  if (id.includes('gpt') || id.includes('openai')) return 'openai';
}

function agentBrand(harness: string, model?: string) {
  const client = matchBrand(harness);
  // A local runtime (dsh / deepseek) may host several families. Prefer the model over a repository owner.
  const family = model && (matchBrand(model.split('/').at(-1)!) ?? matchBrand(model));
  return client === 'deepseek' || !client ? family || client : client;
}

export function brandStyle(harness: string, model?: string) {
  const brand = agentBrand(harness, model);
  return brand ? { backgroundImage: `url("${icons[brand]}")` } : undefined;
}

export function AgentIcon({
  harness,
  model,
  size = 18,
  className,
}: {
  harness: string;
  model?: string;
  size?: number;
  className?: string;
}) {
  const brand = agentBrand(harness, model);
  if (!brand) return <Bot className={className} aria-hidden="true" size={size} />;
  return <img className={className} data-brand={brand} src={icons[brand]} width={size} height={size} alt="" />;
}

import type { AssistantKind } from './jobs.js';
import { directoryKey, type ProjectDirectory } from './projectGroups.js';

export const BOT_INTERVALS = [15, 60, 240, 720, 1440] as const;
export interface BotConfig {
  name: string;
  project: string;
  members: ProjectDirectory[];
  enabled: boolean;
  intervalMinutes: number;
  mode: 'rules' | 'model';
  assistant?: AssistantKind;
  model?: string;
  thinking?: string;
  instructions: string;
  memory: string;
}

export interface BotTip extends ProjectDirectory {
  id: string;
  source: 'rules' | 'model';
  text: string;
  rowKey?: string;
  createdAt: string;
  status: 'new' | 'seen' | 'done' | 'dismissed';
}

export interface BotRun {
  at: string;
  trigger: 'manual' | 'schedule';
  status: 'ok' | 'unchanged' | 'offline' | 'failed' | 'interrupted';
  added: number;
  summary: string;
  warnings: string[];
}

export interface ProjectBot extends BotConfig {
  id: string;
  revision: number;
  running: boolean;
  runningTrigger?: BotRun['trigger'];
  nextRunAt?: string;
  runs: BotRun[];
  tips: BotTip[];
}

/** Model tips may summarize any previously selected directory, even when
 * their display anchor is a directory that remains in scope. */
export function retainedBotTips(bot: ProjectBot, members: ProjectDirectory[]): BotTip[] {
  const scope = new Set(members.map(directoryKey));
  const removed = bot.members.some(member => !scope.has(directoryKey(member)));
  return bot.tips.filter(tip => scope.has(directoryKey(tip)) && !(removed && tip.source === 'model'));
}

export type BotRequest =
  | { action: 'save'; config: BotConfig; id?: string; revision?: number }
  | { action: 'delete' | 'pause' | 'resume' | 'run'; id: string; revision: number }
  | { action: 'feedback'; id: string; tipId: string; status: BotTip['status'] };

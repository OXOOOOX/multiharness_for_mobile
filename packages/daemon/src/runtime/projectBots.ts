import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  BOT_INTERVALS, directoryKey, retainedBotTips, type BotConfig, type BotRequest, type BotRun, type BotTip,
  type HostInfo, type ProjectBot,
} from '@multiharness/protocol';
import type { SqliteStore } from '../store/sqliteStore.js';
import { checkAssistant, isProjectPath } from './assistant.js';
import { observeProject, type ObservationDeps } from './botObservation.js';
import { suggestForBot } from './suggestions.js';

interface BotDeps extends Pick<ObservationDeps, 'project' | 'native' | 'bridge'> {
  store: SqliteStore;
  hosts: () => HostInfo[];
  hubHostId: string;
  publish: (bots: ProjectBot[]) => void;
  now?: () => number;
  observe?: typeof observeProject;
  suggest?: typeof suggestForBot;
}

const stale = 'Bot 设置已变化，请重新打开设置。';
const iso = (ms: number) => new Date(ms).toISOString();
const next = (bot: BotConfig, now: number) => bot.enabled ? iso(now + bot.intervalMinutes * 60_000) : undefined;

function clean(input: unknown, max: number, required = false) {
  if (typeof input !== 'string' || (required && !input.trim()) || input.length > max || input.includes('\0')) {
    throw new Error('请检查 Bot 名称、项目、指令和记忆的长度。');
  }
  return input.trim();
}

function config(input: BotConfig, hosts: HostInfo[], hubHostId: string): BotConfig {
  if (!input || !['rules', 'model'].includes(input.mode) || typeof input.enabled !== 'boolean' ||
      !BOT_INTERVALS.some(n => n === input.intervalMinutes) || !Array.isArray(input.members) ||
      !input.members.length || input.members.length > 8) throw new Error('请选择 1 至 8 个工作区和有效的巡视间隔。');
  const keys = new Set<string>();
  const members = input.members.map(m => {
    const host = hosts.find(h => h.hostId === m?.hostId && h.mode !== 'hub-only');
    if (!host || !isProjectPath(m.cwd, host.platform)) throw new Error('执行设备或项目路径无效。');
    const paths = host.platform === 'win32' ? path.win32 : path.posix;
    const dir = { hostId: host.hostId, cwd: paths.normalize(m.cwd) };
    const key = directoryKey(dir);
    if (keys.has(key)) throw new Error('请移除重复的工作区。');
    keys.add(key);
    return dir;
  });
  const bot: BotConfig = {
    name: clean(input.name, 50, true), project: clean(input.project, 120, true),
    instructions: clean(input.instructions, 1000), memory: clean(input.memory, 4000),
    members, mode: input.mode, enabled: input.enabled, intervalMinutes: input.intervalMinutes,
  };
  if (input.mode === 'model') {
    if (!input.assistant || !['codex', 'gemini', 'deepseek', 'antigravity'].includes(input.assistant)) {
      throw new Error('请选择可用的助理。');
    }
    bot.assistant = input.assistant;
    if (input.model !== undefined) bot.model = clean(input.model, 512, true);
    if (input.thinking !== undefined) bot.thinking = clean(input.thinking, 80, true);
    if (bot.enabled) checkAssistant({ ...bot, assistant: input.assistant }, hosts, hubHostId);
  }
  return bot;
}

// One Hub owns scheduling. The browser can disconnect and reconnect without
// changing deadlines, and an overdue Bot runs just once on wake-up.
export class ProjectBots {
  private readonly store: SqliteStore;
  private readonly now: () => number;
  private readonly active = new Map<string, { control: AbortController; done: Promise<void> }>();
  private timer?: NodeJS.Timeout;
  private closed = false;

  constructor(private deps: BotDeps) {
    this.store = deps.store;
    this.now = deps.now ?? Date.now;
  }

  private publish() {
    this.deps.publish(this.store.listBots());
  }

  private record(bot: ProjectBot, run: BotRun, fingerprint?: string) {
    bot.running = false;
    delete bot.runningTrigger;
    bot.runs = [run, ...bot.runs].slice(0, 12);
    bot.nextRunAt = next(bot, this.now());
    this.store.saveBot(bot, fingerprint);
  }

  start() {
    if (this.closed || this.timer) return;
    for (const bot of this.store.listBots()) {
      if (!bot.running) continue;
      // The old process may have submitted a model request. Never replay it after a crash.
      this.record(bot, { at: iso(this.now()), trigger: bot.runningTrigger ?? 'schedule', status: 'interrupted', added: 0,
        summary: '主控服务重启，上次巡视已中断。', warnings: [] });
    }
    this.timer = setInterval(() => this.tick(), 10_000).unref();
    this.tick();
  }

  tick() {
    if (this.closed || this.active.size) return;
    const due = this.store.listBots().filter(b => b.enabled && !b.running && b.nextRunAt && Date.parse(b.nextRunAt) <= this.now())
      .sort((a, b) => a.nextRunAt!.localeCompare(b.nextRunAt!))[0];
    if (due) this.launch(due, 'schedule');
  }

  handle(input: BotRequest): { bots: ProjectBot[] } {
    if (this.closed || !input || typeof input !== 'object') throw new Error('无法操作 Bot。');
    const current = typeof input.id === 'string' ? this.store.getBot(input.id) : undefined;
    if (input.action !== 'save' || input.id !== undefined) {
      if (!current || (input.action !== 'feedback' && current.revision !== input.revision)) throw new Error(stale);
    }
    if (input.action === 'save') {
      if (current?.running) throw new Error('请先暂停正在进行的巡视。');
      if (!current && this.store.listBots().length >= 24) throw new Error('已达到 24 个项目 Bot 的上限。');
      const settings = config(input.config, this.deps.hosts(), this.deps.hubHostId);
      const bot: ProjectBot = {
        ...settings, id: current?.id ?? randomUUID(), revision: (current?.revision ?? 0) + 1, running: false,
        tips: current ? retainedBotTips(current, settings.members) : [], runs: current?.runs ?? [],
        nextRunAt: settings.enabled ? iso(this.now()) : undefined,
      };
      this.store.saveBot(bot, '');
    } else if (current) {
      switch (input.action) {
        case 'delete':
          this.active.get(current.id)?.control.abort();
          this.store.deleteBot(current.id);
          break;
        case 'pause':
          this.active.get(current.id)?.control.abort();
          current.enabled = false;
          current.revision++;
          current.nextRunAt = undefined;
          if (current.running) this.record(current, { at: iso(this.now()), trigger: current.runningTrigger ?? 'manual',
            status: 'interrupted', added: 0, warnings: [], summary: '已停止巡视。' });
          else this.store.saveBot(current);
          break;
        case 'resume':
          if (current.enabled || current.running) throw new Error('Bot 已启用或正在巡视。');
          config({ ...current, enabled: true }, this.deps.hosts(), this.deps.hubHostId);
          this.store.saveBot({ ...current, revision: current.revision + 1, enabled: true, nextRunAt: iso(this.now()) });
          break;
        case 'run':
          if (this.active.size || current.running) throw new Error('已有巡视正在进行，请稍后再试。');
          this.launch(current, 'manual');
          return { bots: this.store.listBots() };
        case 'feedback': {
          const tip = current.tips.find(t => t.id === input.tipId);
          if (!tip || !['new', 'seen', 'done', 'dismissed'].includes(input.status)) throw new Error('建议或处理状态无效。');
          tip.status = input.status;
          this.store.saveBot(current);
          break;
        }
        default: throw new Error('未知的 Bot 操作。');
      }
    }
    this.publish();
    this.tick();
    return { bots: this.store.listBots() };
  }

  private launch(bot: ProjectBot, trigger: BotRun['trigger']) {
    const control = new AbortController();
    bot.running = true;
    bot.runningTrigger = trigger;
    bot.nextRunAt = undefined;
    this.store.saveBot(bot);
    this.publish();
    const done = Promise.resolve().then(() => this.run(bot, trigger, control.signal)).finally(() => {
      this.active.delete(bot.id);
      if (!this.closed) { this.publish(); this.tick(); }
    });
    this.active.set(bot.id, { control, done });
  }

  private async run(bot: ProjectBot, trigger: BotRun['trigger'], cancel: AbortSignal) {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(240_000)]);
    const { id, members } = bot;
    const run: BotRun = { trigger, status: 'ok', added: 0, at: iso(this.now()), summary: '', warnings: [] };
    let stage = '读取工作区失败，请检查设备连接与目录权限。';
    try {
      signal.throwIfAborted();
      const { hosts, hubHostId, project, native, bridge } = this.deps;
      const facts = await (this.deps.observe ?? observeProject)(members, {
        hosts: hosts(), sessions: this.store.listSessions(-1), project, native, bridge,
      }, signal);
      signal.throwIfAborted();
      run.warnings = facts.warnings.slice(0, 8);
      if (!facts.online) {
        run.status = 'offline';
        run.summary = '没有可读取的工作区，本次跳过。';
        this.record(this.store.getBot(id)!, run);
        return;
      }
      if (trigger === 'schedule' && facts.fingerprint === this.store.botFingerprint(id)) {
        run.status = 'unchanged';
        run.summary = '项目状态无变化，跳过重复分析。';
        this.record(this.store.getBot(id)!, run);
        return;
      }
      const candidates: Omit<BotTip, 'id' | 'status' | 'createdAt'>[] =
        facts.tips.map(t => ({ ...t, source: 'rules' }));
      if (bot.mode === 'model' && bot.assistant) {
        stage = '模型分析失败，请检查登录状态、模型和 Thinking 设置。';
        const origin = facts.onlineMembers[0];
        try {
          const response = await (this.deps.suggest ?? suggestForBot)({
            name: bot.name, project: bot.project, memory: bot.memory, instructions: bot.instructions,
            assistant: bot.assistant, model: bot.model, thinking: bot.thinking,
            tasks: facts.tasks, branches: facts.branches,
            history: this.store.getBot(id)!.tips.slice(0, 12).map(({ text, status }) => ({ text, status })),
          }, hosts(), hubHostId, signal);
          signal.throwIfAborted();
          for (const text of response.suggestions) candidates.push({ ...origin, text, source: 'model' });
        } catch {
          signal.throwIfAborted();
          // Keep the local results even when the model needs a login or is offline.
          run.status = 'failed';
          run.warnings.unshift(stage);
        }
      }
      // Feedback can arrive during inference. Merge into the latest persisted record.
      const latest = this.store.getBot(id)!;
      const added: BotTip[] = [];
      for (const tip of candidates) {
        if (!members.some(m => directoryKey(m) === directoryKey(tip))) continue;
        if ([...added, ...latest.tips].some(t => directoryKey(t) === directoryKey(tip) &&
            t.text === tip.text && t.rowKey === tip.rowKey)) continue;
        added.push({ ...tip, id: randomUUID(), createdAt: iso(this.now()), status: 'new' });
      }
      latest.tips = [...added, ...latest.tips].slice(0, 48);
      run.added = added.length;
      run.summary = '已检查 ' + facts.online + ' 个工作区，新增 ' + added.length + ' 条建议。';
      if (run.status === 'failed') run.summary += '模型分析失败，已保留本地检查结果。';
      this.record(latest, run, run.status === 'ok' ? facts.fingerprint : '');
    } catch {
      if (cancel.aborted) return;
      run.status = 'failed';
      run.summary = signal.aborted ? '巡视超时，请检查设备和模型状态。' : stage;
      this.record(this.store.getBot(id)!, run);
    }
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const { control } of this.active.values()) control.abort();
    await Promise.allSettled([...this.active.values()].map(a => a.done));
  }
}

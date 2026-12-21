import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_ASSISTANT_PROFILE_ID,
  directoryKey,
  type AgentMode,
  type AntigravityBinding,
  type AssistantKind,
  type AssistantMemoryCategory,
  type AssistantMemoryState,
  type AssistantProfile,
  type AssistantProfileIcon,
  type AuthSessionInfo,
  type EditAssistantMemoryInput,
  type EditAssistantProfileInput,
  type EditProjectGroup,
  type EditSuggestion,
  type ExecutionPlan,
  type ExperimentComparison,
  type OrcaBinding,
  type OrcaDraft,
  type PatchTransferRecord,
  type ProjectAccessMode,
  type ProjectDirectory,
  type SavedSuggestion,
  type ProjectGroup,
  type SourceCapabilityProfile,
  type VisibilityAck,
} from '@multiharness/protocol';
import type {
  ApprovalRequest,
  AssistantJob,
  JobExecution,
  ProjectBot,
  CollabTask,
  HarnessKind,
  HostInfo,
  MailboxMessage,
  SessionEvent,
  SessionSummary,
  UsageAggregate,
  UsageRecord,
} from '@multiharness/protocol';

function isSamePhysicalSpoke(a: HostInfo, b: HostInfo): boolean {
  if (a.hostId === b.hostId || a.mode !== 'spoke' || b.mode !== 'spoke') return false;
  if (a.name.trim().toLowerCase() !== b.name.trim().toLowerCase()) return false;
  if (a.platform !== b.platform || a.arch !== b.arch) return false;
  const ipsA = new Set((a.addresses ?? []).filter(Boolean));
  const sharedIp = (b.addresses ?? []).some((ip) => Boolean(ip) && ipsA.has(ip));
  const sameCpu = Boolean(a.hardware?.cpu && b.hardware?.cpu && a.hardware.cpu === b.hardware.cpu);
  const sameCwd = Boolean(a.nativeCwd && b.nativeCwd && a.nativeCwd === b.nativeCwd);
  const diffConnection = (a.connection ?? 'direct') !== (b.connection ?? 'direct');
  return sharedIp || sameCpu || sameCwd || diffConnection;
}

export class SqliteStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string, dbFileName = 'multiharness.db') {
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, dbFileName);
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS project_bots (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        fingerprint TEXT
      );

      CREATE TABLE IF NOT EXISTS saved_suggestions (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS project_groups (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS assistant_memory (
        key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS assistant_profiles (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hosts (
        host_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq);

      CREATE TABLE IF NOT EXISTS native_requests (
        session_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        digest TEXT NOT NULL,
        PRIMARY KEY(session_id, request_id)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        state TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mailbox_messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT UNIQUE NOT NULL,
        task_id TEXT,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS collab_tasks (
        task_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS assistant_jobs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_thread ON assistant_jobs(thread_id, updated_at);

      CREATE TABLE IF NOT EXISTS executions (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_ledger (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL,
        completion_tokens INTEGER NOT NULL,
        total_tokens INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS source_capabilities (
        scope_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS external_bindings (
        binding_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        host_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS handoff_drafts (
        draft_id TEXT PRIMARY KEY,
        binding_id TEXT,
        expires_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        session_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        payload TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS visibility_acks (
        ack_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        acknowledged_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS patch_transfers (
        transfer_id TEXT PRIMARY KEY,
        request_id TEXT UNIQUE NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS plan_executions (
        plan_id TEXT PRIMARY KEY,
        parent_job_id TEXT,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS experiments (
        experiment_id TEXT PRIMARY KEY,
        request_id TEXT UNIQUE NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const versionRow = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    if ((versionRow?.user_version ?? 0) < 2) {
      this.db.exec('PRAGMA user_version = 2;');
    }
  }

  withTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    }
  }

  getSchemaVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
    return row?.user_version ?? 0;
  }

  close(): void {
    this.db.close();
  }

  getJob(id: string): AssistantJob | undefined {
    const row = this.db.prepare('SELECT payload FROM assistant_jobs WHERE id = ?').get(id);
    return row ? JSON.parse(String(row.payload)) : undefined;
  }

  saveJob(job: AssistantJob): void {
    this.db.prepare(`
      INSERT INTO assistant_jobs (id, thread_id, updated_at, status, payload) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at, status=excluded.status,
        payload=excluded.payload
    `).run(job.id, job.threadId, job.updatedAt, job.status, JSON.stringify(job));
  }

  listJobs(threadId?: string): AssistantJob[] {
    const rows = threadId
      ? this.db.prepare('SELECT payload FROM assistant_jobs WHERE thread_id=? ORDER BY rowid DESC LIMIT 12').all(threadId)
      : this.db.prepare(`SELECT payload FROM assistant_jobs WHERE rowid IN
          (SELECT rowid FROM assistant_jobs ORDER BY updated_at DESC LIMIT 150)
          OR status IN ('planning','awaiting_approval','dispatching','running','reconnecting')
          ORDER BY updated_at DESC`).all();
    return rows.map(row => JSON.parse(String(row.payload)));
  }

  listThreadJobsChronological(threadId: string): AssistantJob[] {
    const rows = this.db
      .prepare('SELECT payload FROM assistant_jobs WHERE thread_id = ? ORDER BY rowid ASC')
      .all(threadId);
    return rows.map(row => JSON.parse(String(row.payload)));
  }

  deleteJobsByIds(ids: string[]): void {
    if (!ids.length) return;
    this.withTransaction(() => {
      const del = this.db.prepare('DELETE FROM assistant_jobs WHERE id = ?');
      for (const id of ids) del.run(id);
    });
  }

  getExecution(id: string): JobExecution | undefined {
    const row = this.db.prepare('SELECT payload FROM executions WHERE id=?').get(id);
    return row ? JSON.parse(String(row.payload)) : undefined;
  }

  inFlightJobs(): AssistantJob[] {
    const rows = this.db.prepare(`SELECT payload FROM assistant_jobs
      WHERE status IN ('dispatching','running','reconnecting')`).all();
    return rows.map(row => JSON.parse(String(row.payload)));
  }

  claimExecution(execution: JobExecution): boolean {
    const insert = this.db.prepare('INSERT OR IGNORE INTO executions (id, status, payload) VALUES (?, ?, ?)');
    return insert.run(execution.id, execution.status, JSON.stringify(execution)).changes === 1;
  }

  finishExecution(execution: JobExecution): void {
    this.db.prepare("UPDATE executions SET status=?, payload=? WHERE id=? AND status='running'")
      .run(execution.status, JSON.stringify(execution), execution.id);
  }

  interruptExecutions(): void {
    this.db.exec(`UPDATE executions SET status='interrupted',
      payload=json_set(payload, '$.status', 'interrupted', '$.error', '执行服务已重启，任务中断，请确认后重新提交。')
      WHERE status='running'`);
  }

  listBots(): ProjectBot[] {
    return this.db.prepare('SELECT payload FROM project_bots ORDER BY rowid').all()
      .map(row => JSON.parse(String(row.payload)) as ProjectBot);
  }

  getBot(id: string): ProjectBot | undefined {
    const row = this.db.prepare('SELECT payload FROM project_bots WHERE id = ?').get(id);
    return row ? JSON.parse(String(row.payload)) : undefined;
  }

  botFingerprint(id: string): string | undefined {
    const row = this.db.prepare('SELECT fingerprint FROM project_bots WHERE id = ?').get(id);
    return typeof row?.fingerprint === 'string' ? row.fingerprint : undefined;
  }

  // Keep the run, its suggestions, and the successful observation together.
  saveBot(bot: ProjectBot, fingerprint?: string): void {
    this.db.prepare(`INSERT INTO project_bots (id,payload,fingerprint) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,
        fingerprint=coalesce(excluded.fingerprint,project_bots.fingerprint)`)
      .run(bot.id, JSON.stringify(bot), fingerprint ?? null);
  }

  deleteBot(id: string): void {
    this.db.prepare('DELETE FROM project_bots WHERE id=?').run(id);
  }

  savedSuggestions(): SavedSuggestion[] {
    return this.db.prepare('SELECT payload FROM saved_suggestions ORDER BY rowid DESC').all()
      .map(row => JSON.parse(String(row.payload)) as SavedSuggestion);
  }

  editSuggestion(input: EditSuggestion): SavedSuggestion[] {
    if (input?.action === 'remove' && typeof input.id === 'string') {
      this.db.prepare('DELETE FROM saved_suggestions WHERE id=?').run(input.id);
    } else if (input?.action === 'save' && input.item) {
      const { hostId, cwd, text, source, rowKey } = input.item;
      if (!this.listHosts().some(h => h.hostId === hostId) ||
          typeof cwd !== 'string' || !cwd || cwd.length > 4096 ||
          typeof text !== 'string' || !text.trim() || text.length > 1500 ||
          typeof source !== 'string' || source.length > 100 ||
          (rowKey !== undefined && (typeof rowKey !== 'string' || rowKey.length > 12000))) {
        throw new Error('建议内容或目标无效。');
      }
      const items = this.savedSuggestions();
      const key = directoryKey({ hostId, cwd });
      if (items.some(s => directoryKey(s) === key && s.text === text && s.rowKey === rowKey)) return items;
      if (items.length >= 500) throw new Error('已保存 500 条建议，请先清理过期建议。');
      const id = crypto.randomUUID();
      const item = { id, hostId, cwd, text, source, rowKey, createdAt: new Date().toISOString() };
      this.db.prepare('INSERT INTO saved_suggestions (id,payload) VALUES (?,?)').run(id, JSON.stringify(item));
    } else throw new Error('无效的建议操作。');
    return this.savedSuggestions();
  }

  listProjectGroups(): ProjectGroup[] {
    return this.db.prepare('SELECT payload FROM project_groups ORDER BY rowid').all()
      .map(row => JSON.parse(String(row.payload)) as ProjectGroup);
  }

  private buildDefaultAssistantProfile(nowIso = new Date().toISOString()): AssistantProfile {
    return {
      id: DEFAULT_ASSISTANT_PROFILE_ID,
      name: '通用助理',
      role: '跨设备统筹与日常协作总助',
      icon: 'sparkles',
      maxParallelSubagents: 3,
      isDefault: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  ensureDefaultAssistantProfile(): AssistantProfile {
    const existing = this.db.prepare('SELECT payload FROM assistant_profiles WHERE id = ?')
      .get(DEFAULT_ASSISTANT_PROFILE_ID) as { payload: string } | undefined;
    if (existing) {
      try {
        return { ...(JSON.parse(String(existing.payload)) as AssistantProfile), id: DEFAULT_ASSISTANT_PROFILE_ID, isDefault: true };
      } catch {
        // Fall through to re-seed default profile if corrupted.
      }
    }
    const def = this.buildDefaultAssistantProfile();
    this.db.prepare(`
      INSERT INTO assistant_profiles (id, payload, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).run(def.id, JSON.stringify(def), def.updatedAt);
    return def;
  }

  listAssistantProfiles(): AssistantProfile[] {
    this.ensureDefaultAssistantProfile();
    const rows = this.db.prepare('SELECT payload FROM assistant_profiles ORDER BY rowid ASC').all() as Array<{ payload: string }>;
    const profiles: AssistantProfile[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.payload)) as AssistantProfile;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.name === 'string') {
          profiles.push(parsed.id === DEFAULT_ASSISTANT_PROFILE_ID ? { ...parsed, isDefault: true } : parsed);
        }
      } catch {
        // Skip malformed row.
      }
    }
    return profiles.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  }

  getAssistantProfile(id: string): AssistantProfile | undefined {
    const targetId = id.trim();
    if (!targetId) return undefined;
    if (targetId === DEFAULT_ASSISTANT_PROFILE_ID) {
      return this.ensureDefaultAssistantProfile();
    }
    const row = this.db.prepare('SELECT payload FROM assistant_profiles WHERE id = ?').get(targetId) as { payload: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(String(row.payload)) as AssistantProfile;
    } catch {
      return undefined;
    }
  }

  editAssistantProfile(input: EditAssistantProfileInput): { profiles: AssistantProfile[]; profile?: AssistantProfile } {
    this.ensureDefaultAssistantProfile();
    const validIcons = new Set<AssistantProfileIcon>(['sparkles', 'code', 'compass', 'layers', 'bot', 'flask']);
    const validHarnesses = new Set<AssistantKind>(['codex', 'gemini', 'deepseek', 'antigravity']);
    const validModes = new Set<AgentMode>(['auto', 'native', 'background']);
    const normalizeStringList = (raw: unknown, maxItems: number, maxLen: number, label: string): string[] | undefined => {
      if (raw === undefined) return undefined;
      if (!Array.isArray(raw) || raw.length > maxItems) {
        throw new Error(`${label}最多支持 ${maxItems} 项。`);
      }
      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of raw) {
        if (typeof item !== 'string' || /[\x00-\x1f]/.test(item)) {
          throw new Error(`${label}包含无效字符。`);
        }
        const trimmed = item.trim();
        if (!trimmed) continue;
        if (trimmed.length > maxLen) throw new Error(`${label}单项不能超过 ${maxLen} 个字符。`);
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      }
      return out.length ? out : undefined;
    };

    if (input.action === 'delete') {
      const targetId = typeof input.id === 'string' ? input.id.trim() : '';
      if (!targetId) throw new Error('请指定要删除的助理 ID。');
      if (targetId === DEFAULT_ASSISTANT_PROFILE_ID) throw new Error('默认通用助理不可删除。');
      const existing = this.getAssistantProfile(targetId);
      if (!existing) throw new Error('未找到指定的助理。');
      this.withTransaction(() => {
        this.db.prepare('DELETE FROM assistant_profiles WHERE id = ?').run(targetId);
        this.db.prepare('DELETE FROM assistant_memory WHERE key = ?').run(`profile:${targetId}`);
        this.db.prepare(`
          UPDATE assistant_jobs
          SET payload = json_set(payload, '$.profileId', ?)
          WHERE json_extract(payload, '$.profileId') = ?
        `).run(DEFAULT_ASSISTANT_PROFILE_ID, targetId);
      });
      return { profiles: this.listAssistantProfiles() };
    }

    if (input.action !== 'save') {
      throw new Error('不支持的助理配置操作。');
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > 40 || /[\x00-\x1f]/.test(name)) {
      throw new Error('助理名称不能为空且不超过 40 个字符。');
    }
    const role = typeof input.role === 'string' ? input.role.trim() : undefined;
    if (role && (role.length > 120 || /[\x00-\x1f]/.test(role))) {
      throw new Error('助理职责说明不能超过 120 个字符。');
    }
    const icon = input.icon;
    if (icon !== undefined && !validIcons.has(icon)) {
      throw new Error('不支持的助理图标。');
    }
    const systemPrompt = typeof input.systemPrompt === 'string' ? input.systemPrompt.trim() : undefined;
    if (systemPrompt && systemPrompt.length > 4000) {
      throw new Error('助理角色规则不能超过 4000 个字符。');
    }
    const defaultHarness = input.defaultHarness;
    if (defaultHarness !== undefined && !validHarnesses.has(defaultHarness)) {
      throw new Error('不支持的默认 Harness。');
    }
    const defaultModel = typeof input.defaultModel === 'string' ? input.defaultModel.trim() || undefined : undefined;
    if (defaultModel && defaultModel.length > 120) {
      throw new Error('默认模型标识过长。');
    }
    const defaultThinking = typeof input.defaultThinking === 'string' ? input.defaultThinking.trim() || undefined : undefined;
    if (defaultThinking && defaultThinking.length > 40) {
      throw new Error('默认思考强度标识过长。');
    }
    const defaultMode = input.defaultMode;
    if (defaultMode !== undefined && !validModes.has(defaultMode)) {
      throw new Error('不支持的默认执行模式。');
    }
    const defaultProjectIds = normalizeStringList(input.defaultProjectIds, 8, 120, '默认引入项目');
    const enabledTools = normalizeStringList(input.enabledTools, 16, 64, '启用插件工具');
    const rawParallel = input.maxParallelSubagents;
    let maxParallelSubagents = 3;
    if (rawParallel !== undefined) {
      if (!Number.isInteger(rawParallel) || rawParallel < 1 || rawParallel > 4) {
        throw new Error('并发子任务上限必须为 1 至 4 的整数。');
      }
      maxParallelSubagents = rawParallel;
    }

    const nowIso = new Date().toISOString();
    const requestedId = typeof input.id === 'string' ? input.id.trim() : '';
    let profile: AssistantProfile;
    if (requestedId) {
      const existing = this.getAssistantProfile(requestedId);
      if (!existing) throw new Error('未找到指定的助理。');
      profile = {
        id: existing.id,
        name,
        ...(role ? { role } : {}),
        ...(icon ? { icon } : { icon: existing.icon ?? 'sparkles' }),
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(defaultHarness ? { defaultHarness } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(defaultThinking ? { defaultThinking } : {}),
        ...(defaultMode ? { defaultMode } : {}),
        ...(defaultProjectIds ? { defaultProjectIds } : {}),
        maxParallelSubagents,
        ...(enabledTools ? { enabledTools } : {}),
        ...(existing.id === DEFAULT_ASSISTANT_PROFILE_ID ? { isDefault: true } : {}),
        createdAt: existing.createdAt,
        updatedAt: nowIso,
      };
    } else {
      const currentProfiles = this.listAssistantProfiles();
      if (currentProfiles.length >= 20) {
        throw new Error('助理数量已达上限（20 个），请先删除不常用的助理。');
      }
      profile = {
        id: `asst_${crypto.randomUUID().slice(0, 8)}`,
        name,
        ...(role ? { role } : {}),
        icon: icon ?? 'bot',
        ...(systemPrompt ? { systemPrompt } : {}),
        ...(defaultHarness ? { defaultHarness } : {}),
        ...(defaultModel ? { defaultModel } : {}),
        ...(defaultThinking ? { defaultThinking } : {}),
        ...(defaultMode ? { defaultMode } : {}),
        ...(defaultProjectIds ? { defaultProjectIds } : {}),
        maxParallelSubagents,
        ...(enabledTools ? { enabledTools } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    }

    this.db.prepare(`
      INSERT INTO assistant_profiles (id, payload, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).run(profile.id, JSON.stringify(profile), nowIso);

    return { profiles: this.listAssistantProfiles(), profile };
  }

  private resolveMemoryDbKey(scope?: string): { scope: string; dbKey: string } {
    const clean = typeof scope === 'string' ? scope.trim() : '';
    if (!clean || clean === 'global') {
      return { scope: 'global', dbKey: 'global' };
    }
    if (clean.length > 120 || /[\x00-\x1f:]/.test(clean)) {
      throw new Error('无效的记忆作用域。');
    }
    return { scope: clean, dbKey: `profile:${clean}` };
  }

  private parseMemoryPayload(payload: string): AssistantMemoryState {
    try {
      const parsed = JSON.parse(payload) as Partial<AssistantMemoryState>;
      return {
        notes: typeof parsed.notes === 'string' ? parsed.notes : '',
        items: Array.isArray(parsed.items) ? parsed.items : [],
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      };
    } catch {
      return { notes: '', items: [], updatedAt: '' };
    }
  }

  getAssistantMemory(scope = 'global'): AssistantMemoryState {
    const { dbKey } = this.resolveMemoryDbKey(scope);
    const row = this.db.prepare('SELECT payload FROM assistant_memory WHERE key = ?').get(dbKey) as
      | { payload: string }
      | undefined;
    if (!row) {
      return { notes: '', items: [], updatedAt: '' };
    }
    return this.parseMemoryPayload(String(row.payload));
  }

  listAssistantScopedMemories(): Record<string, AssistantMemoryState> {
    const rows = this.db.prepare("SELECT key, payload FROM assistant_memory WHERE key LIKE 'profile:%'").all() as Array<{
      key: string;
      payload: string;
    }>;
    const map: Record<string, AssistantMemoryState> = {};
    for (const row of rows) {
      const profileId = String(row.key).slice('profile:'.length);
      if (profileId) {
        map[profileId] = this.parseMemoryPayload(String(row.payload));
      }
    }
    return map;
  }

  editAssistantMemory(input: EditAssistantMemoryInput): AssistantMemoryState {
    const { scope, dbKey } = this.resolveMemoryDbKey(input.scope);
    if (scope !== 'global' && !this.getAssistantProfile(scope)) {
      throw new Error('指定的助理不存在。');
    }
    const current = this.getAssistantMemory(scope);
    const updatedAt = new Date().toISOString();
    const validCategories = new Set<string>(['preference', 'device', 'workflow', 'fact']);
    let next: AssistantMemoryState;

    if (input.action === 'save_notes') {
      if (typeof input.notes !== 'string' || input.notes.length > 4000) {
        throw new Error('记忆说明必须是字符串且不超过 4000 个字符。');
      }
      next = {
        ...current,
        notes: input.notes.trimEnd(),
        updatedAt,
      };
    } else if (input.action === 'add_item') {
      const content = typeof input.content === 'string' ? input.content.trim() : '';
      if (!content || content.length > 500) {
        throw new Error('记忆内容不能为空且不超过 500 个字符。');
      }
      if (current.items.length >= 60) {
        throw new Error('记忆条目已达上限（60 条），请先清理旧条目。');
      }
      let category: AssistantMemoryCategory | undefined;
      if (input.category !== undefined) {
        if (!validCategories.has(input.category)) {
          throw new Error('不支持的记忆分类。');
        }
        category = input.category;
      }
      next = {
        ...current,
        items: [
          ...current.items,
          {
            id: crypto.randomUUID(),
            content,
            ...(category ? { category } : {}),
            updatedAt,
          },
        ],
        updatedAt,
      };
    } else if (input.action === 'remove_item') {
      if (typeof input.id !== 'string' || !input.id.trim()) {
        throw new Error('请指定要删除的记忆条目 ID。');
      }
      next = {
        ...current,
        items: current.items.filter((it) => it.id !== input.id),
        updatedAt,
      };
    } else {
      throw new Error('不支持的记忆操作。');
    }

    this.db.prepare(`
      INSERT INTO assistant_memory (key, payload, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).run(dbKey, JSON.stringify(next), updatedAt);
    return next;
  }

  // Only the hub edits these labels. Paths are revalidated on the owning device
  // whenever they are used, even if a link was saved while that device was offline.
  editProjectGroup(input: EditProjectGroup): { groups: ProjectGroup[]; saved?: ProjectGroup } {
    const validAccessModes = new Set<string>(['readonly', 'approval_required', 'workspace_write', 'native_default']);
    const parseAccessMode = (value: unknown, label: string): ProjectAccessMode | undefined => {
      if (value === undefined || value === '') return undefined;
      if (typeof value !== 'string' || !validAccessModes.has(value)) {
        throw new Error(`${label}无效，仅支持 readonly / approval_required / workspace_write / native_default。`);
      }
      return value as ProjectAccessMode;
    };
    const normalizeRelativePaths = (raw: unknown, label: string): string[] | undefined => {
      if (raw === undefined) return undefined;
      if (!Array.isArray(raw) || raw.length > 16) {
        throw new Error(`${label}最多支持 16 条相对路径。`);
      }
      const seen = new Set<string>();
      const out: string[] = [];
      for (const entry of raw) {
        if (typeof entry !== 'string' || /[\0\r\n]/.test(entry)) {
          throw new Error(`${label}包含无效字符。`);
        }
        const cleaned = entry
          .trim()
          .replace(/\\/g, '/')
          .replace(/^(?:\.\/)+/, '')
          .replace(/\/+$/, '');
        if (!cleaned) continue;
        if (cleaned.length > 200) {
          throw new Error(`${label}单条路径不能超过 200 个字符。`);
        }
        if (cleaned.startsWith('/') || /^[a-z]:/i.test(cleaned)) {
          throw new Error(`${label}请填写相对于工作根目录的路径，不要使用绝对路径。`);
        }
        if (cleaned.split('/').includes('..')) {
          throw new Error(`${label}不允许包含 .. 越界路径。`);
        }
        if (!seen.has(cleaned)) {
          seen.add(cleaned);
          out.push(cleaned);
        }
      }
      return out.length ? out : undefined;
    };

    const groups = this.listProjectGroups();
    if (!input || !['save', 'forget'].includes(input.action)) throw new Error('未知的项目操作。');
    if (input.id !== undefined || input.action === 'forget') {
      const current = groups.find(g => g.id === input.id);
      if (!current || current.revision !== input.revision) throw new Error('项目已变化，请刷新后再试。');
    }
    if (input.action === 'forget') {
      this.db.prepare('DELETE FROM project_groups WHERE id=?').run(input.id);
      return { groups: this.listProjectGroups() };
    }
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100 ||
        !Array.isArray(input.members) || !input.members.length || input.members.length > 32) {
      throw new Error('请填写项目名称和 1 到 32 个项目目录。');
    }
    const groupAccessMode = parseAccessMode(input.accessMode, '项目文件权限');
    const occupied = new Set(groups.filter(g => g.id !== input.id).flatMap(g => g.members.map(directoryKey)));
    const hosts = this.listHosts();
    const members: ProjectDirectory[] = input.members.map(m => {
      const host = hosts.find(h => h.hostId === m?.hostId && h.mode !== 'hub-only');
      if (!host || typeof m.cwd !== 'string' || m.cwd.length > 4096 || /[\0\r\n]/.test(m.cwd)) {
        throw new Error('项目目录或执行设备无效。');
      }
      const paths = host.platform === 'win32' ? path.win32 : path.posix;
      const cwd = m.cwd.trim();
      if (!paths.isAbsolute(cwd) || (host.platform === 'win32' && !/^[a-z]:[\\/]|^\\\\/i.test(cwd))) {
        throw new Error('请填写执行设备上的绝对路径。');
      }
      const focusPaths = normalizeRelativePaths(m.focusPaths, '优先搜索范围');
      const excludePaths = normalizeRelativePaths(m.excludePaths, '排除路径');
      const memberAccessMode = parseAccessMode(m.accessMode, '设备文件权限');
      const member: ProjectDirectory = {
        hostId: host.hostId,
        cwd: paths.normalize(cwd),
        ...(focusPaths ? { focusPaths } : {}),
        ...(excludePaths ? { excludePaths } : {}),
        ...(memberAccessMode ? { accessMode: memberAccessMode } : {}),
      };
      const key = directoryKey(member);
      if (occupied.has(key)) throw new Error('该目录已关联，请先从原项目移除重复目录。');
      occupied.add(key);
      return member;
    });
    const note = input.note === undefined ? '' : typeof input.note === 'string' ? input.note.trim() : '';
    if (input.note !== undefined && (typeof input.note !== 'string' || note.length > 240)) {
      throw new Error('项目备注不能超过 240 个字符。');
    }
    const isDefault = Boolean(input.isDefault);
    if (isDefault) {
      for (const other of groups) {
        if (other.id !== input.id && other.isDefault) {
          const { isDefault: _removed, ...rest } = other;
          this.db.prepare('UPDATE project_groups SET payload=? WHERE id=?').run(JSON.stringify(rest), other.id);
        }
      }
    }
    const saved: ProjectGroup = {
      id: input.id ?? crypto.randomUUID(),
      name: input.name.trim(),
      members,
      revision: input.id ? input.revision! + 1 : 1,
      ...(isDefault ? { isDefault: true } : {}),
      ...(note ? { note } : {}),
      ...(groupAccessMode ? { accessMode: groupAccessMode } : {}),
    };
    this.db.prepare('INSERT INTO project_groups (id,payload) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload')
      .run(saved.id, JSON.stringify(saved));
    return { groups: this.listProjectGroups(), saved };
  }

  upsertHost(host: HostInfo): void {
    const stmt = this.db.prepare(`
      INSERT INTO hosts (host_id, payload, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(host_id) DO UPDATE SET
        payload = excluded.payload,
        updated_at = excluded.updated_at
    `);
    stmt.run(host.hostId, JSON.stringify(host), host.lastSeenAt);
  }

  mergeDuplicateSpokeHosts(
    incoming: HostInfo,
    activeHostIds: Set<string> = new Set([incoming.hostId]),
  ): { removedHostIds: string[]; migratedProjectGroups: ProjectGroup[] } {
    if (incoming.mode !== 'spoke') {
      return { removedHostIds: [], migratedProjectGroups: [] };
    }
    return this.withTransaction(() => {
      const duplicates = this.listHosts().filter(
        (h) => !activeHostIds.has(h.hostId) && isSamePhysicalSpoke(h, incoming),
      );
      if (!duplicates.length) {
        return { removedHostIds: [], migratedProjectGroups: [] };
      }
      const removedIds = new Set(duplicates.map((h) => h.hostId));
      const delHost = this.db.prepare('DELETE FROM hosts WHERE host_id = ?');
      for (const oldId of removedIds) {
        delHost.run(oldId);
      }
      const migratedProjectGroups: ProjectGroup[] = [];
      const updateGroup = this.db.prepare('UPDATE project_groups SET payload = ? WHERE id = ?');
      for (const group of this.listProjectGroups()) {
        if (!group.members.some((m) => removedIds.has(m.hostId))) continue;
        const incomingKeys = new Set(
          group.members
            .filter((m) => m.hostId === incoming.hostId)
            .map((m) => directoryKey(m)),
        );
        const nextMembers: ProjectDirectory[] = [];
        const seenKeys = new Set<string>();
        for (const member of group.members) {
          if (removedIds.has(member.hostId)) {
            const migrated: ProjectDirectory = { ...member, hostId: incoming.hostId };
            const key = directoryKey(migrated);
            if (incomingKeys.has(key) || seenKeys.has(key)) continue;
            seenKeys.add(key);
            nextMembers.push(migrated);
          } else {
            const key = directoryKey(member);
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            nextMembers.push(member);
          }
        }
        const updated: ProjectGroup = {
          ...group,
          members: nextMembers,
          revision: group.revision + 1,
        };
        updateGroup.run(JSON.stringify(updated), updated.id);
        migratedProjectGroups.push(updated);
      }
      return {
        removedHostIds: Array.from(removedIds),
        migratedProjectGroups,
      };
    });
  }

  deduplicateOfflineSpokeHosts(): { removedHostIds: string[]; migratedProjectGroups: ProjectGroup[] } {
    const spokes = this.listHosts().filter((h) => h.mode === 'spoke');
    if (spokes.length < 2) {
      return { removedHostIds: [], migratedProjectGroups: [] };
    }
    const referencedCounts = new Map<string, number>();
    for (const group of this.listProjectGroups()) {
      for (const member of group.members) {
        referencedCounts.set(member.hostId, (referencedCounts.get(member.hostId) ?? 0) + 1);
      }
    }
    const visited = new Set<string>();
    const removedHostIds: string[] = [];
    const migratedMap = new Map<string, ProjectGroup>();
    for (const host of spokes) {
      if (visited.has(host.hostId)) continue;
      const cluster = [host];
      visited.add(host.hostId);
      for (const candidate of spokes) {
        if (visited.has(candidate.hostId)) continue;
        if (cluster.some((item) => isSamePhysicalSpoke(item, candidate))) {
          cluster.push(candidate);
          visited.add(candidate.hostId);
        }
      }
      if (cluster.length < 2) continue;
      cluster.sort((a, b) => {
        const refDiff = (referencedCounts.get(b.hostId) ?? 0) - (referencedCounts.get(a.hostId) ?? 0);
        if (refDiff !== 0) return refDiff;
        return (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? '');
      });
      const kept = cluster[0];
      const merged = this.mergeDuplicateSpokeHosts(kept, new Set([kept.hostId]));
      removedHostIds.push(...merged.removedHostIds);
      for (const g of merged.migratedProjectGroups) {
        migratedMap.set(g.id, g);
      }
    }
    return {
      removedHostIds,
      migratedProjectGroups: Array.from(migratedMap.values()),
    };
  }

  listHosts(): HostInfo[] {
    const rows = this.db.prepare('SELECT payload FROM hosts ORDER BY updated_at DESC').all() as Array<{
      payload: string;
    }>;
    return rows.map((r) => JSON.parse(r.payload) as HostInfo);
  }

  upsertSession(session: SessionSummary): void {
    const stmt = this.db.prepare(`
      INSERT INTO sessions (session_id, host_id, harness, status, payload, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        status = excluded.status,
        payload = excluded.payload,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      session.sessionId,
      session.hostId,
      session.harness,
      session.status,
      JSON.stringify(session),
      session.updatedAt,
    );
  }

  getSession(sessionId: string): SessionSummary | null {
    const row = this.db
      .prepare('SELECT payload FROM sessions WHERE session_id = ?')
      .get(sessionId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as SessionSummary) : null;
  }

  findNative(hostId: string, harness: HarnessKind, externalId: string): SessionSummary | null {
    const row = this.db.prepare(`SELECT payload FROM sessions WHERE host_id=? AND harness=?
      AND json_type(payload,'$.native')='object' AND json_extract(payload,'$.externalSessionId')=?`)
      .get(hostId, harness, externalId);
    return row ? JSON.parse(String(row.payload)) : null;
  }

  findBridge(hostId: string, remoteAgentId: string, externalId: string): SessionSummary | null {
    const row = this.db.prepare(`SELECT payload FROM sessions WHERE host_id=? AND harness='harness_remote'
      AND json_extract(payload,'$.remoteAgentId')=? AND json_extract(payload,'$.externalSessionId')=?`)
      .get(hostId, remoteAgentId, externalId);
    return row ? JSON.parse(String(row.payload)) : null;
  }

  claimNativeRequest(sessionId: string, requestId: string, digest: string): boolean {
    const inserted = this.db.prepare('INSERT OR IGNORE INTO native_requests VALUES (?,?,?)')
      .run(sessionId, requestId, digest);
    if (inserted.changes) return true;
    const prev = this.db.prepare('SELECT digest FROM native_requests WHERE session_id=? AND request_id=?')
      .get(sessionId, requestId);
    if (prev?.digest !== digest) throw new Error('请求 ID 已用于其他操作。');
    return false;
  }

  listSessions(limit = 100): SessionSummary[] {
    const rows = this.db
      .prepare(`SELECT payload FROM sessions WHERE status IN ('running','awaiting_approval','awaiting_input')
          OR rowid IN (SELECT rowid FROM sessions ORDER BY updated_at DESC LIMIT ?)
          ORDER BY updated_at DESC`)
      .all(limit) as Array<{ payload: string }>;
    return rows.map((r) => JSON.parse(r.payload) as SessionSummary);
  }

  appendEvent(event: SessionEvent): void {
    this.db
      .prepare(
        'INSERT INTO events (event_id, session_id, ts, payload) VALUES (?, ?, ?, ?)',
      )
      .run(event.id, event.sessionId, event.ts, JSON.stringify(event));
  }

  listSessionEvents(sessionId: string, limit = 500): SessionEvent[] {
    const rows = this.db
      .prepare('SELECT payload FROM events WHERE session_id = ? ORDER BY seq ASC LIMIT ?')
      .all(sessionId, limit) as Array<{ payload: string }>;
    return rows.map((r) => JSON.parse(r.payload) as SessionEvent);
  }

  replaceSessionEvents(sessionId: string, events: SessionEvent[]): void {
    this.withTransaction(() => {
      this.db.prepare('DELETE FROM events WHERE session_id = ?').run(sessionId);
      const ins = this.db.prepare(
        'INSERT INTO events (event_id, session_id, ts, payload) VALUES (?, ?, ?, ?)',
      );
      for (const event of events) {
        ins.run(event.id, sessionId, event.ts, JSON.stringify(event));
      }
    });
  }

  upsertApproval(approval: ApprovalRequest): void {
    this.db
      .prepare(`
        INSERT INTO approvals (approval_id, session_id, state, payload, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(approval_id) DO UPDATE SET
          state = excluded.state,
          payload = excluded.payload
      `)
      .run(
        approval.id,
        approval.sessionId,
        approval.state,
        JSON.stringify(approval),
        approval.createdAt,
      );
  }

  getApproval(approvalId: string): ApprovalRequest | null {
    const row = this.db
      .prepare('SELECT payload FROM approvals WHERE approval_id = ?')
      .get(approvalId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as ApprovalRequest) : null;
  }

  listApprovals(limit = 100): ApprovalRequest[] {
    const rows = this.db
      .prepare(`SELECT payload FROM approvals WHERE state='pending'
          OR rowid IN (SELECT rowid FROM approvals ORDER BY created_at DESC LIMIT ?)
          ORDER BY created_at DESC`)
      .all(limit) as Array<{ payload: string }>;
    return rows.map((r) => JSON.parse(r.payload) as ApprovalRequest);
  }

  upsertMailboxMessage(msg: MailboxMessage): void {
    this.db
      .prepare(`
        INSERT INTO mailbox_messages (message_id, task_id, created_at, payload)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          payload = excluded.payload
      `)
      .run(msg.id, msg.taskId ?? null, msg.createdAt, JSON.stringify(msg));
  }

  listMailboxMessages(limit = 150): MailboxMessage[] {
    const rows = this.db
      .prepare('SELECT payload FROM mailbox_messages ORDER BY seq DESC LIMIT ?')
      .all(limit) as Array<{ payload: string }>;
    return rows.map((r) => JSON.parse(r.payload) as MailboxMessage).reverse();
  }

  upsertTask(task: CollabTask): void {
    this.db
      .prepare(`
        INSERT INTO collab_tasks (task_id, status, updated_at, payload)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          status = excluded.status,
          updated_at = excluded.updated_at,
          payload = excluded.payload
      `)
      .run(task.id, task.status, task.updatedAt, JSON.stringify(task));
  }

  getTask(taskId: string): CollabTask | null {
    const row = this.db
      .prepare('SELECT payload FROM collab_tasks WHERE task_id = ?')
      .get(taskId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as CollabTask) : null;
  }

  listTasks(limit = 50): CollabTask[] {
    const rows = this.db
      .prepare('SELECT payload FROM collab_tasks ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Array<{ payload: string }>;
    return rows.map((r) => JSON.parse(r.payload) as CollabTask);
  }

  recordUsage(usage: UsageRecord): void {
    this.db
      .prepare(`
        INSERT OR IGNORE INTO usage_ledger
          (id, session_id, host_id, harness, prompt_tokens, completion_tokens, total_tokens, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        usage.id,
        usage.sessionId,
        usage.hostId,
        usage.harness,
        usage.promptTokens,
        usage.completionTokens,
        usage.totalTokens,
        usage.createdAt,
      );
  }

  getUsageAggregate(): UsageAggregate {
    const byHarnessRows = this.db
      .prepare(`
        SELECT
          harness,
          COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
          COALESCE(SUM(completion_tokens), 0) AS completionTokens,
          COALESCE(SUM(total_tokens), 0) AS totalTokens,
          COUNT(DISTINCT session_id) AS sessionCount
        FROM usage_ledger
        GROUP BY harness
      `)
      .all() as Array<{
      harness: HarnessKind;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      sessionCount: number;
    }>;

    const byHostRows = this.db
      .prepare(`
        SELECT
          host_id AS hostId,
          COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
          COALESCE(SUM(completion_tokens), 0) AS completionTokens,
          COALESCE(SUM(total_tokens), 0) AS totalTokens,
          COUNT(DISTINCT session_id) AS sessionCount
        FROM usage_ledger
        GROUP BY host_id
      `)
      .all() as Array<{
      hostId: string;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      sessionCount: number;
    }>;

    const totalsRow = this.db
      .prepare(`
        SELECT
          COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
          COALESCE(SUM(completion_tokens), 0) AS completionTokens,
          COALESCE(SUM(total_tokens), 0) AS totalTokens,
          COUNT(DISTINCT session_id) AS sessionCount
        FROM usage_ledger
      `)
      .get() as {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      sessionCount: number;
    };

    return {
      byHarness: byHarnessRows,
      byHost: byHostRows,
      totals: totalsRow,
    };
  }

  upsertSourceCapability(profile: SourceCapabilityProfile): void {
    this.db.prepare(`
      INSERT INTO source_capabilities (scope_key, payload, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(scope_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).run(profile.scopeKey, JSON.stringify(profile), profile.verifiedAt);
  }

  listSourceCapabilities(hostId?: string): SourceCapabilityProfile[] {
    const rows = this.db.prepare('SELECT payload FROM source_capabilities ORDER BY updated_at DESC').all() as Array<{ payload: string }>;
    const all = rows.map(r => JSON.parse(r.payload) as SourceCapabilityProfile);
    return hostId ? all.filter(c => c.hostId === hostId) : all;
  }

  deleteSourceCapabilities(hostId?: string): void {
    if (!hostId) {
      this.db.exec('DELETE FROM source_capabilities');
      return;
    }
    const items = this.listSourceCapabilities(hostId);
    const del = this.db.prepare('DELETE FROM source_capabilities WHERE scope_key = ?');
    for (const item of items) del.run(item.scopeKey);
  }

  upsertExternalBinding(bindingId: string, kind: 'orca' | 'antigravity', hostId: string, payload: OrcaBinding | AntigravityBinding, updatedAt: string): void {
    this.db.prepare(`
      INSERT INTO external_bindings (binding_id, kind, host_id, payload, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(binding_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).run(bindingId, kind, hostId, JSON.stringify(payload), updatedAt);
  }

  getExternalBinding<T>(bindingId: string): T | null {
    const row = this.db.prepare('SELECT payload FROM external_bindings WHERE binding_id = ?').get(bindingId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as T) : null;
  }

  listExternalBindings<T>(kind?: 'orca' | 'antigravity'): T[] {
    const rows = (kind
      ? this.db.prepare('SELECT payload FROM external_bindings WHERE kind = ? ORDER BY updated_at DESC').all(kind)
      : this.db.prepare('SELECT payload FROM external_bindings ORDER BY updated_at DESC').all()) as Array<{ payload: string }>;
    return rows.map(r => JSON.parse(r.payload) as T);
  }

  deleteExternalBinding(bindingId: string): void {
    this.db.prepare('DELETE FROM external_bindings WHERE binding_id = ?').run(bindingId);
  }

  saveHandoffDraft(draft: OrcaDraft): void {
    this.db.prepare(`
      INSERT INTO handoff_drafts (draft_id, binding_id, expires_at, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT(draft_id) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at
    `).run(draft.draftId, draft.bindingId, draft.expiresAt, JSON.stringify(draft));
  }

  getHandoffDraft(draftId: string): OrcaDraft | null {
    const row = this.db.prepare('SELECT payload FROM handoff_drafts WHERE draft_id = ?').get(draftId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as OrcaDraft) : null;
  }

  deleteHandoffDraftsForBinding(bindingId: string): void {
    this.db.prepare('DELETE FROM handoff_drafts WHERE binding_id = ?').run(bindingId);
  }

  purgeExpiredDrafts(nowIso = new Date().toISOString()): void {
    this.db.prepare('DELETE FROM handoff_drafts WHERE expires_at <= ?').run(nowIso);
  }

  saveAuthSession(sessionHash: string, info: AuthSessionInfo): void {
    this.db.prepare(`
      INSERT INTO auth_sessions (session_hash, kind, scope_json, expires_at, revoked_at, payload)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_hash) DO UPDATE SET revoked_at = excluded.revoked_at, payload = excluded.payload
    `).run(sessionHash, info.kind, JSON.stringify(info.scope ?? {}), info.expiresAt, info.revokedAt ?? null, JSON.stringify(info));
  }

  getAuthSession(sessionHash: string): AuthSessionInfo | null {
    const row = this.db.prepare('SELECT payload FROM auth_sessions WHERE session_hash = ?').get(sessionHash) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as AuthSessionInfo) : null;
  }

  listAuthSessions(): Array<{ sessionHash: string; info: AuthSessionInfo }> {
    const rows = this.db.prepare('SELECT session_hash, payload FROM auth_sessions').all() as Array<{ session_hash: string; payload: string }>;
    return rows.map(r => ({ sessionHash: r.session_hash, info: JSON.parse(r.payload) as AuthSessionInfo }));
  }

  revokeAuthSession(sessionHash: string, revokedAt = new Date().toISOString()): void {
    const cur = this.getAuthSession(sessionHash);
    if (!cur) return;
    const next: AuthSessionInfo = { ...cur, revokedAt };
    this.saveAuthSession(sessionHash, next);
  }

  revokeAuthSessionsByKind(kind: AuthSessionInfo['kind'], revokedAt = new Date().toISOString()): void {
    for (const { sessionHash, info } of this.listAuthSessions()) {
      if (info.kind === kind && !info.revokedAt) {
        this.saveAuthSession(sessionHash, { ...info, revokedAt });
      }
    }
  }

  revokeAuthSessionsByBinding(bindingId: string, revokedAt = new Date().toISOString()): void {
    for (const { sessionHash, info } of this.listAuthSessions()) {
      if (info.scope?.bindingId === bindingId && !info.revokedAt) {
        this.saveAuthSession(sessionHash, { ...info, revokedAt });
      }
    }
  }

  getVisibilityAck(ackKey: string): VisibilityAck | null {
    const row = this.db.prepare('SELECT payload FROM visibility_acks WHERE ack_key = ?').get(ackKey) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as VisibilityAck) : null;
  }

  saveVisibilityAck(ack: VisibilityAck): void {
    this.db.prepare(`
      INSERT INTO visibility_acks (ack_key, payload, acknowledged_at) VALUES (?, ?, ?)
      ON CONFLICT(ack_key) DO UPDATE SET payload = excluded.payload, acknowledged_at = excluded.acknowledged_at
    `).run(ack.ackKey, JSON.stringify(ack), ack.acknowledgedAt);
  }

  savePatchTransfer(record: PatchTransferRecord): void {
    this.db.prepare(`
      INSERT INTO patch_transfers (transfer_id, request_id, status, payload, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(transfer_id) DO UPDATE SET status = excluded.status, payload = excluded.payload, updated_at = excluded.updated_at
    `).run(record.transferId, record.requestId, record.status, JSON.stringify(record), record.updatedAt);
  }

  getPatchTransfer(transferId: string): PatchTransferRecord | null {
    const row = this.db.prepare('SELECT payload FROM patch_transfers WHERE transfer_id = ?').get(transferId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as PatchTransferRecord) : null;
  }

  getPatchTransferByRequestId(requestId: string): PatchTransferRecord | null {
    const row = this.db.prepare('SELECT payload FROM patch_transfers WHERE request_id = ?').get(requestId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as PatchTransferRecord) : null;
  }

  listPatchTransfers(limit = 50): PatchTransferRecord[] {
    const rows = this.db.prepare('SELECT payload FROM patch_transfers ORDER BY updated_at DESC LIMIT ?').all(limit) as Array<{ payload: string }>;
    return rows.map(r => JSON.parse(r.payload) as PatchTransferRecord);
  }

  savePlan(plan: ExecutionPlan): void {
    this.db.prepare(`
      INSERT INTO plan_executions (plan_id, parent_job_id, status, payload, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(plan_id) DO UPDATE SET status = excluded.status, payload = excluded.payload, updated_at = excluded.updated_at
    `).run(plan.planId, plan.parentJobId ?? null, plan.status, JSON.stringify(plan), plan.updatedAt);
  }

  getPlan(planId: string): ExecutionPlan | null {
    const row = this.db.prepare('SELECT payload FROM plan_executions WHERE plan_id = ?').get(planId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as ExecutionPlan) : null;
  }

  getPlanByRequestId(requestId: string): ExecutionPlan | null {
    const row = this.db.prepare("SELECT payload FROM plan_executions WHERE json_extract(payload, '$.requestId') = ?").get(requestId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as ExecutionPlan) : null;
  }

  listPlans(limit = 50): ExecutionPlan[] {
    const rows = this.db.prepare('SELECT payload FROM plan_executions ORDER BY updated_at DESC LIMIT ?').all(limit) as Array<{ payload: string }>;
    return rows.map(r => JSON.parse(r.payload) as ExecutionPlan);
  }

  saveExperiment(exp: ExperimentComparison): void {
    this.db.prepare(`
      INSERT INTO experiments (experiment_id, request_id, status, payload, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(experiment_id) DO UPDATE SET status = excluded.status, payload = excluded.payload, updated_at = excluded.updated_at
    `).run(exp.experimentId, exp.requestId, exp.status, JSON.stringify(exp), exp.updatedAt);
  }

  getExperiment(experimentId: string): ExperimentComparison | null {
    const row = this.db.prepare('SELECT payload FROM experiments WHERE experiment_id = ?').get(experimentId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as ExperimentComparison) : null;
  }

  getExperimentByRequestId(requestId: string): ExperimentComparison | null {
    const row = this.db.prepare('SELECT payload FROM experiments WHERE request_id = ?').get(requestId) as { payload: string } | undefined;
    return row ? (JSON.parse(row.payload) as ExperimentComparison) : null;
  }

  listExperiments(limit = 50): ExperimentComparison[] {
    const rows = this.db.prepare('SELECT payload FROM experiments ORDER BY updated_at DESC LIMIT ?').all(limit) as Array<{ payload: string }>;
    return rows.map(r => JSON.parse(r.payload) as ExperimentComparison);
  }
}

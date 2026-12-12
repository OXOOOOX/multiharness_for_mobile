import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ApprovalRequest,
  CollabTask,
  HarnessKind,
  HostInfo,
  MailboxMessage,
  SessionEvent,
  SessionSummary,
  UsageAggregate,
  UsageRecord,
} from '@multiharness/protocol';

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
    `);
  }

  close(): void {
    this.db.close();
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

  listSessions(limit = 100): SessionSummary[] {
    const rows = this.db
      .prepare('SELECT payload FROM sessions ORDER BY updated_at DESC LIMIT ?')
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
      .prepare('SELECT payload FROM approvals ORDER BY created_at DESC LIMIT ?')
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
}

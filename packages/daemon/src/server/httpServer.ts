import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import type {
  CollabWorkflowPresetInput,
  CreateSessionInput,
  ResolveApprovalInput,
  SendMailboxInput,
  SessionEvent,
  SystemSnapshot,
} from '@multiharness/protocol';
import type { DaemonConfig } from '../config.js';
import type { SqliteStore } from '../store/sqliteStore.js';

export interface HttpApiDeps {
  config: DaemonConfig;
  store: SqliteStore;
  getSnapshot: () => Promise<SystemSnapshot>;
  createSession: (input: CreateSessionInput) => Promise<unknown>;
  sendPrompt: (sessionId: string, prompt: string) => Promise<unknown>;
  abortSession: (sessionId: string) => Promise<unknown>;
  listSessionEvents: (sessionId: string) => SessionEvent[];
  resolveApproval: (input: ResolveApprovalInput) => Promise<unknown>;
  sendMailbox: (input: SendMailboxInput) => Promise<unknown>;
  launchCollabPreset: (input: CollabWorkflowPresetInput) => Promise<unknown>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(JSON.stringify(data));
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

export function createHttpServer(deps: HttpApiDeps): http.Server {
  const isAuthorized = (req: http.IncomingMessage, url: URL): boolean => {
    if (deps.config.noAuth) return true;
    const queryToken = url.searchParams.get('token');
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    return (queryToken || bearerToken) === deps.config.token;
  };

  return http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    if (pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        hostId: deps.config.hostId,
        hostName: deps.config.hostName,
        mode: deps.config.mode,
        authRequired: !deps.config.noAuth,
      });
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (!isAuthorized(req, url)) {
        sendJson(res, 401, { error: 'Unauthorized: invalid or missing pairing token' });
        return;
      }

      try {
        if (method === 'GET' && pathname === '/api/snapshot') {
          sendJson(res, 200, await deps.getSnapshot());
          return;
        }
        if (method === 'GET' && pathname === '/api/hosts') {
          const snap = await deps.getSnapshot();
          sendJson(res, 200, { hosts: snap.hosts });
          return;
        }
        if (method === 'GET' && pathname === '/api/sessions') {
          sendJson(res, 200, { sessions: deps.store.listSessions() });
          return;
        }
        if (method === 'POST' && pathname === '/api/sessions') {
          const body = await readJsonBody<CreateSessionInput>(req);
          const session = await deps.createSession(body);
          sendJson(res, 201, { session });
          return;
        }

        const sessionEventMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
        if (method === 'GET' && sessionEventMatch) {
          const sessionId = decodeURIComponent(sessionEventMatch[1]);
          sendJson(res, 200, { events: deps.listSessionEvents(sessionId) });
          return;
        }

        const sessionPromptMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/);
        if (method === 'POST' && sessionPromptMatch) {
          const sessionId = decodeURIComponent(sessionPromptMatch[1]);
          const body = await readJsonBody<{ prompt: string }>(req);
          const session = await deps.sendPrompt(sessionId, body.prompt);
          sendJson(res, 200, { session });
          return;
        }

        const sessionAbortMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/abort$/);
        if (method === 'POST' && sessionAbortMatch) {
          const sessionId = decodeURIComponent(sessionAbortMatch[1]);
          const session = await deps.abortSession(sessionId);
          sendJson(res, 200, { session });
          return;
        }

        if (method === 'GET' && pathname === '/api/approvals') {
          sendJson(res, 200, { approvals: deps.store.listApprovals() });
          return;
        }

        const approvalResolveMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
        if (method === 'POST' && approvalResolveMatch) {
          const approvalId = decodeURIComponent(approvalResolveMatch[1]);
          const body = await readJsonBody<Omit<ResolveApprovalInput, 'approvalId'>>(req);
          const approval = await deps.resolveApproval({ ...body, approvalId });
          sendJson(res, 200, { approval });
          return;
        }

        if (method === 'GET' && pathname === '/api/mailbox') {
          sendJson(res, 200, { messages: deps.store.listMailboxMessages() });
          return;
        }

        if (method === 'POST' && pathname === '/api/mailbox') {
          const body = await readJsonBody<SendMailboxInput>(req);
          const message = await deps.sendMailbox(body);
          sendJson(res, 201, { message });
          return;
        }

        if (method === 'GET' && pathname === '/api/tasks') {
          sendJson(res, 200, { tasks: deps.store.listTasks() });
          return;
        }

        if (method === 'POST' && pathname === '/api/tasks/preset') {
          const body = await readJsonBody<CollabWorkflowPresetInput>(req);
          const task = await deps.launchCollabPreset(body);
          sendJson(res, 201, { task });
          return;
        }

        if (method === 'GET' && pathname === '/api/usage') {
          sendJson(res, 200, { usage: deps.store.getUsageAggregate() });
          return;
        }

        sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
      } catch (err) {
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    serveStaticPwa(deps.config.pwaDir, pathname, res);
  });
}

function serveStaticPwa(pwaDir: string, pathname: string, res: http.ServerResponse): void {
  if (!fs.existsSync(pwaDir)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><body style="font-family:sans-serif;background:#0b101b;color:#e5e7eb;padding:24px;">
      <h2>MultiHarness Daemon 运行中</h2>
      <p>尚未构建 Mobile PWA 静态资源（<code>apps/mobile-pwa/dist</code>），请先执行 <code>npm run build</code>。</p>
      </body></html>`,
    );
    return;
  }

  const normalized = path.posix.normalize(pathname === '/' ? '/index.html' : pathname);
  const relPath = normalized.replace(/^\/+/, '');
  let targetFile = path.resolve(pwaDir, relPath);

  if (!targetFile.startsWith(path.resolve(pwaDir))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
    targetFile = path.join(pwaDir, 'index.html');
  }

  if (!fs.existsSync(targetFile)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = path.extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': contentType });
  fs.createReadStream(targetFile).pipe(res);
}

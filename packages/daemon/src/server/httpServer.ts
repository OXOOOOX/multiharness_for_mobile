import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { URL } from 'node:url';
import type {
  CollabWorkflowPresetInput,
  CreateSessionInput,
  ForkAssistantThreadInput,
  ForkSessionInput,
  RewindAssistantThreadInput,
  RewindSessionInput,
  UpdateSessionInput,
  ResolveApprovalInput,
  SendMailboxInput,
  SessionEvent,
  SystemSnapshot,
  SubmitJobInput,
  AssistantJob,
  EditAssistantMemoryInput,
  EditAssistantProfileInput,
  BotRequest, SuggestionRequest, EditSuggestion, NativeRequest, ProjectRequest, EditProjectGroup, BridgeSessionsRequest,
  OrcaBindingRequest,
  PatchPreviewRequest,
  PatchTransferRequest,
  SubmitPlanInput,
  WritebackRequest,
  SubmitExperimentInput,
  ObservationTarget,
  WorkerScope,
} from '@multiharness/protocol';
import type { DaemonConfig, FeatureFlags } from '../config.js';
import type { SqliteStore } from '../store/sqliteStore.js';
import { AuthError, type AuthManager } from './authManager.js';

export interface HttpApiDeps {
  config: DaemonConfig;
  store: SqliteStore;
  auth: AuthManager;
  getFeatures: () => FeatureFlags;
  updateFeatures: (patch: Partial<FeatureFlags>) => FeatureFlags;
  getSnapshot: () => Promise<SystemSnapshot>;
  submitJob: (input: SubmitJobInput) => AssistantJob;
  bots: (input: BotRequest) => unknown;
  suggest: (input: SuggestionRequest) => Promise<unknown>;
  editSuggestion: (input: EditSuggestion) => unknown;
  project: (input: ProjectRequest) => Promise<unknown>;
  bridgeSessions: (input: BridgeSessionsRequest) => Promise<unknown>;
  editProjectGroup: (input: EditProjectGroup) => unknown;
  editAssistantMemory?: (input: EditAssistantMemoryInput) => unknown;
  editAssistantProfile?: (input: EditAssistantProfileInput) => unknown;
  native: (input: NativeRequest) => Promise<unknown>;
  createSession: (input: CreateSessionInput) => Promise<unknown>;
  sendPrompt: (sessionId: string, prompt: string, requestId?: string, leaseToken?: string) => Promise<unknown>;
  abortSession: (sessionId: string) => Promise<unknown>;
  updateSession: (sessionId: string, input: UpdateSessionInput) => unknown;
  forkSession: (sessionId: string, input: ForkSessionInput) => Promise<unknown>;
  rewindSession: (sessionId: string, input: RewindSessionInput) => Promise<unknown>;
  forkThread: (input: ForkAssistantThreadInput) => unknown;
  rewindThread: (input: RewindAssistantThreadInput) => unknown;
  listSessionEvents: (sessionId: string) => SessionEvent[];
  resolveApproval: (input: ResolveApprovalInput) => Promise<unknown>;
  sendMailbox: (input: SendMailboxInput) => Promise<unknown>;
  launchCollabPreset: (input: CollabWorkflowPresetInput) => Promise<unknown>;
  getCapabilities: (hostId?: string) => unknown;
  probeCapabilities: (hostId?: string) => Promise<unknown>;
  checkHostNetwork?: (hostId?: string) => Promise<unknown>;
  getOrcaStatus: () => unknown;
  getOrcaCandidates: () => Promise<unknown>;
  editOrcaBinding: (input: OrcaBindingRequest) => unknown;
  probeOrcaDirectSend: (input: Record<string, unknown>) => unknown;
  getOrcaPluginContext: (scope: WorkerScope) => Promise<unknown>;
  createOrcaDraft: (scope: WorkerScope, body: { title?: string; prompt: string }) => unknown;
  getOrcaDraft: (draftId: string) => unknown;
  getAntigravityBindings: () => unknown;
  editAntigravityBinding: (input: Record<string, unknown>) => unknown;
  ingestAntigravityHook: (raw: Record<string, unknown>) => unknown;
  readAntigravityThread: (bindingId: string, conversationId: string) => unknown;
  locateAntigravityThread: (bindingId: string, conversationId: string) => unknown;
  previewPatchTransfer: (input: PatchPreviewRequest) => Promise<unknown>;
  requestPatchTransfer: (input: PatchTransferRequest) => Promise<unknown>;
  listPatchTransfers: () => unknown;
  cleanupPatchTransfer: (transferId: string) => Promise<unknown>;
  submitPlan: (input: SubmitPlanInput) => unknown;
  listPlans: () => unknown;
  getPlan: (planId: string) => unknown;
  modifyPlan: (planId: string, patch: Record<string, unknown>) => unknown;
  cancelPlan: (planId: string) => unknown;
  prepareWriteback: (planId: string, input: WritebackRequest) => unknown;
  submitExperiment: (input: SubmitExperimentInput) => Promise<unknown>;
  listExperiments: () => unknown;
  getExperiment: (experimentId: string) => unknown;
  cancelExperiment: (experimentId: string) => Promise<unknown>;
  revokeObservation: (target: ObservationTarget) => Promise<void>;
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

function corsHeaders(req: http.IncomingMessage, strictOrigin: boolean): Record<string, string> {
  const origin = req.headers.origin;
  const host = req.headers.host;
  const allowedOrigin = strictOrigin
    ? (origin && host && origin === 'http://' + host ? origin : undefined)
    : '*';
  return {
    'Content-Type': 'application/json; charset=utf-8',
    ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin } : {}),
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
  };
}

function sendJson(res: http.ServerResponse, status: number, data: unknown, req?: http.IncomingMessage, strictOrigin = false, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    ...(req ? corsHeaders(req, strictOrigin) : {
      'Content-Type': 'application/json; charset=utf-8',
      ...(!strictOrigin ? { 'Access-Control-Allow-Origin': '*' } : {}),
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
    }),
    ...extraHeaders,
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

export function isLocalConsole(req: http.IncomingMessage): boolean {
  const { remoteAddress, localPort } = req.socket;
  if (!remoteAddress || !['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(remoteAddress)) return false;
  const host = req.headers.host;
  if (!host || !['localhost', '127.0.0.1', '[::1]'].some(name => host === name + ':' + localPort)) return false;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  return !req.headers.origin || req.headers.origin === 'http://' + host;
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
    if (deps.config.desktop && !isLocalConsole(req)) {
      res.writeHead(403).end('Local console only');
      return;
    }
    const features = deps.getFeatures();
    const strictOrigin = deps.config.desktop || features.desktopUserSession;
    const method = req.method || 'GET';
    const url = URL.parse(req.url || '/', 'http://localhost');
    if (!url) {
      res.writeHead(400).end();
      return;
    }
    const pathname = url.pathname;

    if (method === 'OPTIONS') {
      const headers = corsHeaders(req, strictOrigin);
      delete headers['Content-Type'];
      res.writeHead(204, headers);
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
        desktopUserSession: features.desktopUserSession,
        features,
      }, req, strictOrigin);
      return;
    }

    if (pathname.startsWith('/api/orca-plugin/v1/')) {
      try {
        if (!features.orcaPlugin) {
          sendJson(res, 403, { error: 'Orca 插件桥接未启用。' }, req, strictOrigin);
          return;
        }
        if (!deps.auth.validateLoopbackRequest(req, req.socket.localPort)) {
          sendJson(res, 403, { error: 'Orca Worker 仅限本机回环访问。' }, req, strictOrigin);
          return;
        }
        const bearer = req.headers.authorization?.startsWith('Bearer ')
          ? req.headers.authorization.slice(7).trim()
          : '';
        const sessionInfo = deps.auth.authenticate(bearer, 'orca_worker');
        const requestedBindingId = url.searchParams.get('bindingId') || undefined;
        const scope = deps.auth.assertWorkerScope(sessionInfo, { bindingId: requestedBindingId });
        res.setHeader('Cache-Control', 'no-store');
        if (method === 'GET' && pathname === '/api/orca-plugin/v1/context') {
          sendJson(res, 200, await deps.getOrcaPluginContext(scope), req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/orca-plugin/v1/drafts') {
          if (!features.orcaDrafts) {
            sendJson(res, 403, { error: 'Orca 面板草稿功能未启用。' }, req, strictOrigin);
            return;
          }
          deps.auth.assertWorkerScope(sessionInfo, { requireDrafts: true });
          const body = await readJsonBody<{ title?: string; prompt: string }>(req);
          sendJson(res, 201, deps.createOrcaDraft(scope, body), req, strictOrigin);
          return;
        }
        sendJson(res, 404, { error: '未知的 Orca Worker 接口。' }, req, strictOrigin);
      } catch (err) {
        const status = err instanceof AuthError ? err.statusCode : 400;
        sendJson(res, status, { error: err instanceof Error ? err.message : String(err) }, req, strictOrigin);
      }
      return;
    }

    if (pathname.startsWith('/api/')) {
      if (method === 'POST' && pathname === '/api/auth/exchange') {
        try {
          if (!deps.auth.validateLoopbackRequest(req, req.socket.localPort) && !isAuthorized(req, url)) {
            sendJson(res, 403, { error: '禁止非授权来源兑换配对码。' }, req, strictOrigin);
            return;
          }
          const body = await readJsonBody<{ code: string }>(req);
          const issued = deps.auth.exchangePairingCode(body.code);
          const extra = issued.info.kind === 'web_user'
            ? { 'Set-Cookie': `mh_session=${issued.token}; HttpOnly; SameSite=Strict; Path=/` }
            : undefined;
          sendJson(res, 200, issued, req, strictOrigin, extra);
        } catch (err) {
          const status = err instanceof AuthError ? err.statusCode : 400;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) }, req, strictOrigin);
        }
        return;
      }

      if (features.desktopUserSession) {
        const extracted = deps.auth.extractTokenFromRequest(req, url);
        const allowPairingCodeBootstrap =
          method === 'POST' && pathname === '/api/auth/pairing-code' && isAuthorized(req, url) && !deps.config.noAuth;
        if (!allowPairingCodeBootstrap) {
          try {
            if (!extracted) {
              throw new AuthError('需要有效 Web 用户会话令牌。', 'UNAUTHENTICATED', 401);
            }
            deps.auth.authenticate(extracted, 'web_user');
          } catch (err) {
            if (err instanceof AuthError && err.code === 'TOKEN_KIND_MISMATCH') {
              sendJson(res, 403, { error: err.message }, req, strictOrigin);
              return;
            }
            if (!deps.config.desktop && isAuthorized(req, url) && !extracted) {
              sendJson(res, 401, { error: '请先使用一次性配对码建立 Web 用户会话。' }, req, strictOrigin);
              return;
            }
            const status = err instanceof AuthError ? err.statusCode : 401;
            sendJson(res, status, { error: err instanceof Error ? err.message : String(err) }, req, strictOrigin);
            return;
          }
        }
      } else if (!deps.config.desktop && !isAuthorized(req, url)) {
        sendJson(res, 401, { error: 'Unauthorized: invalid or missing pairing token' }, req, strictOrigin);
        return;
      }

      try {
        if (method === 'POST' && pathname === '/api/auth/pairing-code') {
          const body = await readJsonBody<{ kind: 'web_user' | 'orca_worker'; scope?: WorkerScope; ttlMs?: number }>(req);
          if (body.kind === 'orca_worker' && !features.desktopUserSession && !isAuthorized(req, url) && !deps.config.desktop) {
            sendJson(res, 403, { error: '颁发 Worker 凭据需要先认证管理会话。' }, req, strictOrigin);
            return;
          }
          sendJson(res, 200, deps.auth.issuePairingCode(body.kind, body.scope, body.ttlMs), req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/auth/revoke') {
          const body = await readJsonBody<{ token?: string; bindingId?: string; kind?: 'web_user' | 'orca_worker' }>(req);
          if (body.token) deps.auth.revokeToken(body.token);
          if (body.bindingId) deps.auth.revokeByBinding(body.bindingId);
          if (body.kind) deps.auth.revokeAllByKind(body.kind);
          sendJson(res, 200, { ok: true }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/auth/sessions') {
          sendJson(res, 200, {
            sessions: deps.store.listAuthSessions().map(s => s.info),
          }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/features') {
          sendJson(res, 200, { features: deps.getFeatures() }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/features') {
          const patch = await readJsonBody<Partial<FeatureFlags>>(req);
          sendJson(res, 200, { features: deps.updateFeatures(patch) }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && /^\/api\/drafts\/[^/]+$/.test(pathname)) {
          const draftId = decodeURIComponent(pathname.slice('/api/drafts/'.length));
          const draft = deps.getOrcaDraft(draftId);
          sendJson(res, draft ? 200 : 404, draft ? { draft } : { error: '草稿不存在或已过期。' }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/capabilities') {
          const hostId = url.searchParams.get('hostId') || undefined;
          sendJson(res, 200, { capabilities: deps.getCapabilities(hostId) }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/capabilities/probe') {
          const body = await readJsonBody<{ hostId?: string }>(req);
          sendJson(res, 200, { capabilities: await deps.probeCapabilities(body.hostId) }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/hosts/check-network') {
          if (!deps.checkHostNetwork) {
            sendJson(res, 404, { error: '网络自检未启用。' }, req, strictOrigin);
            return;
          }
          const body = await readJsonBody<{ hostId?: string }>(req);
          sendJson(res, 200, await deps.checkHostNetwork(body.hostId), req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/orca/status') {
          sendJson(res, 200, deps.getOrcaStatus(), req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/orca/candidates') {
          sendJson(res, 200, await deps.getOrcaCandidates(), req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/orca/bindings') {
          sendJson(res, 200, deps.editOrcaBinding(await readJsonBody<OrcaBindingRequest>(req)), req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/orca/direct-send/probe') {
          sendJson(res, 200, deps.probeOrcaDirectSend(await readJsonBody<Record<string, unknown>>(req)), req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/antigravity/bindings') {
          sendJson(res, 200, deps.getAntigravityBindings(), req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/antigravity/bindings') {
          sendJson(res, 200, deps.editAntigravityBinding(await readJsonBody<Record<string, unknown>>(req)), req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/antigravity/hooks') {
          sendJson(res, 200, deps.ingestAntigravityHook(await readJsonBody<Record<string, unknown>>(req)), req, strictOrigin);
          return;
        }
        const agThreadMatch = pathname.match(/^\/api\/antigravity\/threads\/([^/]+)\/([^/]+)$/);
        if (method === 'GET' && agThreadMatch) {
          const bindingId = decodeURIComponent(agThreadMatch[1]);
          const conversationId = decodeURIComponent(agThreadMatch[2]);
          sendJson(res, 200, deps.readAntigravityThread(bindingId, conversationId), req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/antigravity/locate') {
          const body = await readJsonBody<{ bindingId: string; conversationId: string }>(req);
          sendJson(res, 200, { locate: deps.locateAntigravityThread(body.bindingId, body.conversationId) }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/patch-transfer/preview') {
          sendJson(res, 200, await deps.previewPatchTransfer(await readJsonBody<PatchPreviewRequest>(req)), req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/patch-transfer/request') {
          sendJson(res, 202, { transfer: await deps.requestPatchTransfer(await readJsonBody<PatchTransferRequest>(req)) }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/patch-transfer') {
          sendJson(res, 200, { transfers: deps.listPatchTransfers() }, req, strictOrigin);
          return;
        }
        const patchCleanupMatch = pathname.match(/^\/api\/patch-transfer\/([^/]+)\/cleanup$/);
        if (method === 'POST' && patchCleanupMatch) {
          const transferId = decodeURIComponent(patchCleanupMatch[1]);
          sendJson(res, 200, { transfer: await deps.cleanupPatchTransfer(transferId) }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/plans') {
          sendJson(res, 202, { plan: deps.submitPlan(await readJsonBody<SubmitPlanInput>(req)) }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/plans') {
          sendJson(res, 200, { plans: deps.listPlans() }, req, strictOrigin);
          return;
        }
        const planIdMatch = pathname.match(/^\/api\/plans\/([^/]+)$/);
        if (method === 'GET' && planIdMatch) {
          const plan = deps.getPlan(decodeURIComponent(planIdMatch[1]));
          sendJson(res, plan ? 200 : 404, plan ? { plan } : { error: '计划不存在。' }, req, strictOrigin);
          return;
        }
        const planModifyMatch = pathname.match(/^\/api\/plans\/([^/]+)\/modify$/);
        if (method === 'POST' && planModifyMatch) {
          const planId = decodeURIComponent(planModifyMatch[1]);
          sendJson(res, 200, { plan: deps.modifyPlan(planId, await readJsonBody<Record<string, unknown>>(req)) }, req, strictOrigin);
          return;
        }
        const planCancelMatch = pathname.match(/^\/api\/plans\/([^/]+)\/cancel$/);
        if (method === 'POST' && planCancelMatch) {
          const planId = decodeURIComponent(planCancelMatch[1]);
          sendJson(res, 200, { plan: deps.cancelPlan(planId) }, req, strictOrigin);
          return;
        }
        const planWritebackMatch = pathname.match(/^\/api\/plans\/([^/]+)\/writeback$/);
        if (method === 'POST' && planWritebackMatch) {
          const planId = decodeURIComponent(planWritebackMatch[1]);
          sendJson(res, 202, { approval: deps.prepareWriteback(planId, await readJsonBody<WritebackRequest>(req)) }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/experiments') {
          sendJson(res, 202, { experiment: await deps.submitExperiment(await readJsonBody<SubmitExperimentInput>(req)) }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/experiments') {
          sendJson(res, 200, { experiments: deps.listExperiments() }, req, strictOrigin);
          return;
        }
        const expIdMatch = pathname.match(/^\/api\/experiments\/([^/]+)$/);
        if (method === 'GET' && expIdMatch) {
          const experiment = deps.getExperiment(decodeURIComponent(expIdMatch[1]));
          sendJson(res, experiment ? 200 : 404, experiment ? { experiment } : { error: '实验不存在。' }, req, strictOrigin);
          return;
        }
        const expCancelMatch = pathname.match(/^\/api\/experiments\/([^/]+)\/cancel$/);
        if (method === 'POST' && expCancelMatch) {
          const experimentId = decodeURIComponent(expCancelMatch[1]);
          sendJson(res, 200, { experiment: await deps.cancelExperiment(experimentId) }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/observe/revoke') {
          await deps.revokeObservation(await readJsonBody<ObservationTarget>(req));
          sendJson(res, 200, { ok: true }, req, strictOrigin);
          return;
        }

        if (method === 'POST' && ['/api/native', '/api/bots', '/api/suggest', '/api/saved-suggestions', '/api/project', '/api/project-groups', '/api/bridge-sessions'].includes(pathname)) {
          if (deps.config.noAuth) {
            sendJson(res, 403, { error: '访问项目和原生会话需要配对认证。' }, req, strictOrigin);
            return;
          }
          res.setHeader('Cache-Control', 'no-store');
          switch (pathname) {
            case '/api/bots':
              sendJson(res, 200, deps.bots(await readJsonBody<BotRequest>(req)), req, strictOrigin);
              break;
            case '/api/suggest':
              sendJson(res, 200, await deps.suggest(await readJsonBody<SuggestionRequest>(req)), req, strictOrigin);
              break;
            case '/api/saved-suggestions':
              sendJson(res, 200, deps.editSuggestion(await readJsonBody<EditSuggestion>(req)), req, strictOrigin);
              break;
            case '/api/project':
              sendJson(res, 200, await deps.project(await readJsonBody<ProjectRequest>(req)), req, strictOrigin);
              break;
            case '/api/project-groups':
              sendJson(res, 200, deps.editProjectGroup(await readJsonBody<EditProjectGroup>(req)), req, strictOrigin);
              break;
            case '/api/bridge-sessions':
              sendJson(res, 200, await deps.bridgeSessions(await readJsonBody<BridgeSessionsRequest>(req)), req, strictOrigin);
              break;
            default:
              sendJson(res, 200, await deps.native(await readJsonBody<NativeRequest>(req)), req, strictOrigin);
          }
          return;
        }
        if (method === 'GET' && pathname === '/api/assistants') {
          sendJson(res, 200, { profiles: deps.store.listAssistantProfiles() }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/assistants') {
          const input = await readJsonBody<EditAssistantProfileInput>(req);
          const result = deps.editAssistantProfile
            ? deps.editAssistantProfile(input)
            : deps.store.editAssistantProfile(input);
          sendJson(res, 200, result, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/assistant-memory') {
          const scope = url.searchParams.get('scope') || 'global';
          sendJson(res, 200, { memory: deps.store.getAssistantMemory(scope), scope }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/assistant-memory') {
          const input = await readJsonBody<EditAssistantMemoryInput>(req);
          const scope = typeof input.scope === 'string' && input.scope.trim() ? input.scope.trim() : 'global';
          const memory = deps.editAssistantMemory
            ? deps.editAssistantMemory(input)
            : deps.store.editAssistantMemory(input);
          sendJson(res, 200, { memory, scope }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/jobs') {
          const input = await readJsonBody<SubmitJobInput>(req);
          sendJson(res, 202, { job: deps.submitJob(input) }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/jobs') {
          sendJson(res, 200, { jobs: deps.store.listJobs() }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && /^\/api\/jobs\/[^/]+$/.test(pathname)) {
          const job = deps.store.getJob(pathname.slice('/api/jobs/'.length));
          sendJson(res, job ? 200 : 404, job ? { job } : { error: '任务不存在。' }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/snapshot') {
          sendJson(res, 200, await deps.getSnapshot(), req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/hosts') {
          const snap = await deps.getSnapshot();
          sendJson(res, 200, { hosts: snap.hosts }, req, strictOrigin);
          return;
        }
        if (method === 'GET' && pathname === '/api/sessions') {
          sendJson(res, 200, { sessions: deps.store.listSessions() }, req, strictOrigin);
          return;
        }
        if (method === 'POST' && pathname === '/api/sessions') {
          const body = await readJsonBody<CreateSessionInput>(req);
          const session = await deps.createSession(body);
          sendJson(res, 201, { session }, req, strictOrigin);
          return;
        }

        const sessionEventMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
        if (method === 'GET' && sessionEventMatch) {
          const sessionId = decodeURIComponent(sessionEventMatch[1]);
          sendJson(res, 200, { events: deps.listSessionEvents(sessionId) }, req, strictOrigin);
          return;
        }

        const sessionPromptMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/);
        if (method === 'POST' && sessionPromptMatch) {
          const sessionId = decodeURIComponent(sessionPromptMatch[1]);
          const body = await readJsonBody<{ prompt: string; requestId?: string; leaseToken?: string }>(req);
          const session = await deps.sendPrompt(sessionId, body.prompt, body.requestId, body.leaseToken);
          sendJson(res, 200, { session }, req, strictOrigin);
          return;
        }

        const sessionAbortMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/abort$/);
        if (method === 'POST' && sessionAbortMatch) {
          const sessionId = decodeURIComponent(sessionAbortMatch[1]);
          const session = await deps.abortSession(sessionId);
          sendJson(res, 200, { session }, req, strictOrigin);
          return;
        }

        const sessionUpdateMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
        if (method === 'PATCH' && sessionUpdateMatch) {
          const sessionId = decodeURIComponent(sessionUpdateMatch[1]);
          const body = await readJsonBody<UpdateSessionInput>(req);
          const session = deps.updateSession(sessionId, body);
          sendJson(res, 200, { session }, req, strictOrigin);
          return;
        }

        const sessionForkMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/fork$/);
        if (method === 'POST' && sessionForkMatch) {
          const sessionId = decodeURIComponent(sessionForkMatch[1]);
          const body = await readJsonBody<ForkSessionInput>(req);
          sendJson(res, 201, await deps.forkSession(sessionId, body), req, strictOrigin);
          return;
        }

        const sessionRewindMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/rewind$/);
        if (method === 'POST' && sessionRewindMatch) {
          const sessionId = decodeURIComponent(sessionRewindMatch[1]);
          const body = await readJsonBody<RewindSessionInput>(req);
          sendJson(res, 200, await deps.rewindSession(sessionId, body), req, strictOrigin);
          return;
        }

        if (method === 'POST' && pathname === '/api/jobs/fork') {
          const body = await readJsonBody<ForkAssistantThreadInput>(req);
          sendJson(res, 201, deps.forkThread(body), req, strictOrigin);
          return;
        }

        if (method === 'POST' && pathname === '/api/jobs/rewind') {
          const body = await readJsonBody<RewindAssistantThreadInput>(req);
          sendJson(res, 200, deps.rewindThread(body), req, strictOrigin);
          return;
        }

        if (method === 'GET' && pathname === '/api/approvals') {
          sendJson(res, 200, { approvals: deps.store.listApprovals() }, req, strictOrigin);
          return;
        }

        const approvalResolveMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/resolve$/);
        if (method === 'POST' && approvalResolveMatch) {
          const approvalId = decodeURIComponent(approvalResolveMatch[1]);
          const body = await readJsonBody<Omit<ResolveApprovalInput, 'approvalId'>>(req);
          const approval = await deps.resolveApproval({ ...body, approvalId });
          sendJson(res, 200, { approval }, req, strictOrigin);
          return;
        }

        if (method === 'GET' && pathname === '/api/mailbox') {
          sendJson(res, 200, { messages: deps.store.listMailboxMessages() }, req, strictOrigin);
          return;
        }

        if (method === 'POST' && pathname === '/api/mailbox') {
          const body = await readJsonBody<SendMailboxInput>(req);
          const message = await deps.sendMailbox(body);
          sendJson(res, 201, { message }, req, strictOrigin);
          return;
        }

        if (method === 'GET' && pathname === '/api/tasks') {
          sendJson(res, 200, { tasks: deps.store.listTasks() }, req, strictOrigin);
          return;
        }

        if (method === 'POST' && pathname === '/api/tasks/preset') {
          const body = await readJsonBody<CollabWorkflowPresetInput>(req);
          const task = await deps.launchCollabPreset(body);
          sendJson(res, 201, { task }, req, strictOrigin);
          return;
        }

        if (method === 'GET' && pathname === '/api/usage') {
          sendJson(res, 200, { usage: deps.store.getUsageAggregate() }, req, strictOrigin);
          return;
        }

        sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` }, req, strictOrigin);
      } catch (err) {
        const status = err instanceof AuthError ? err.statusCode : 400;
        sendJson(res, status, {
          error: err instanceof Error ? err.message : String(err),
        }, req, strictOrigin);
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

import type { OrcaPluginContext } from '@multiharness/protocol';
import type {
  OrcaAgentInfo,
  OrcaSessionSummary,
  OrcaWorkspaceInfo,
  PanelDeviceStatus,
  PanelViewModel,
  PluginRpcError,
  PluginRpcResponse,
  WorkerCapabilitiesState,
  WorkerDraftPayload,
  WorkerRequestFn,
} from './types.js';

export interface OrcaSidebarPanelOptions {
  workerRequest: WorkerRequestFn;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sanitizeHref(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export class OrcaSidebarPanel {
  readonly #workerRequest: WorkerRequestFn;
  #paired = false;
  #loading = false;
  #context: OrcaPluginContext | null = null;
  #capabilities: WorkerCapabilitiesState | null = null;
  #workspace: OrcaWorkspaceInfo | null = null;
  #agents: OrcaAgentInfo[] = [];
  #sessions: OrcaSessionSummary[] = [];
  #draftTitle = '';
  #draftPrompt = '';
  #lastDraft: WorkerDraftPayload | null = null;
  #locateResult: { located: boolean; cwd: string; manualHint?: string } | null = null;
  #error: PluginRpcError | null = null;

  constructor(options: OrcaSidebarPanelOptions) {
    if (!options || typeof options.workerRequest !== 'function') {
      throw new Error('OrcaSidebarPanel requires a workerRequest callback');
    }
    this.#workerRequest = options.workerRequest;
  }

  onProjectChanged(): void {
    this.#paired = false;
    this.#loading = false;
    this.#context = null;
    this.#capabilities = null;
    this.#workspace = null;
    this.#agents = [];
    this.#sessions = [];
    this.#draftTitle = '';
    this.#draftPrompt = '';
    this.#lastDraft = null;
    this.#locateResult = null;
    this.#error = null;
  }

  setDraftInput(title: string, prompt: string): void {
    this.#draftTitle = title;
    this.#draftPrompt = prompt;
  }

  async pair(input: {
    bindingId: string;
    workerToken: string;
    hubBaseUrl?: string;
    workspaceId?: string;
    cwd?: string;
  }): Promise<PluginRpcResponse> {
    this.#error = null;
    const res = await this.#workerRequest({
      action: 'set_pairing',
      bindingId: input.bindingId,
      workerToken: input.workerToken,
      ...(input.hubBaseUrl !== undefined ? { hubBaseUrl: input.hubBaseUrl } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    });
    if (res.ok && res.action === 'set_pairing') {
      this.#paired = true;
    } else if (!res.ok) {
      this.#paired = false;
      this.#error = res.error;
    }
    return res;
  }

  async unpair(): Promise<void> {
    this.onProjectChanged();
    await this.#workerRequest({ action: 'clear_state' });
  }

  async refresh(input?: { workspaceId?: string; cwd?: string }): Promise<PanelViewModel> {
    this.#loading = true;
    this.#error = null;
    try {
      const res = await this.#workerRequest({
        action: 'get_context',
        ...(input?.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
        ...(input?.cwd !== undefined ? { cwd: input.cwd } : {}),
      });

      if (res.ok && res.action === 'get_context') {
        this.#paired = res.data.paired;
        this.#context = res.data.context;
        this.#capabilities = res.data.capabilities;
        this.#workspace = res.data.workspace;
        this.#agents = res.data.agents;
        this.#sessions = res.data.sessions;
        this.#error = null;
      } else if (!res.ok) {
        this.#paired = res.meta?.paired ?? false;
        this.#capabilities = res.meta?.capabilities ?? this.#capabilities;
        this.#workspace = res.meta?.workspace ?? this.#workspace;
        this.#error = res.error;
        if (
          res.error.code === 'UNPAIRED' ||
          res.error.code === 'UNAUTHORIZED' ||
          res.error.code === 'PROJECT_CHANGED' ||
          res.error.code === 'PROJECT_MISMATCH' ||
          res.error.code === 'BINDING_MISMATCH'
        ) {
          this.#context = null;
          this.#agents = [];
          this.#sessions = [];
          this.#lastDraft = null;
        }
      }
    } finally {
      this.#loading = false;
    }
    return this.renderModel();
  }

  async submitDraft(title?: string, prompt?: string): Promise<PluginRpcResponse> {
    const nextTitle = (title ?? this.#draftTitle).trim();
    const nextPrompt = (prompt ?? this.#draftPrompt).trim();
    this.#draftTitle = nextTitle;
    this.#draftPrompt = nextPrompt;
    this.#error = null;

    const res = await this.#workerRequest({
      action: 'create_draft',
      title: nextTitle,
      prompt: nextPrompt,
    });

    if (res.ok && res.action === 'create_draft') {
      this.#lastDraft = res.data;
      this.#draftPrompt = '';
    } else if (!res.ok) {
      this.#error = res.error;
    }
    return res;
  }

  async onLocateClick(cwd?: string): Promise<PluginRpcResponse> {
    const targetCwd = (cwd ?? this.#context?.cwd ?? this.#workspace?.cwd ?? '').trim();
    const res = await this.#workerRequest({
      action: 'locate_workspace',
      cwd: targetCwd,
      userInitiated: true,
    });
    if (res.ok && res.action === 'locate_workspace') {
      this.#locateResult = {
        located: res.data.located,
        cwd: res.data.cwd,
        ...(res.data.manualHint ? { manualHint: res.data.manualHint } : {}),
      };
    } else if (!res.ok) {
      this.#error = res.error;
    }
    return res;
  }

  renderModel(): PanelViewModel {
    const ctx = this.#context;
    const caps = this.#capabilities;

    const deviceMap = new Map<string, PanelDeviceStatus>();
    const ensureDevice = (hostId: string): PanelDeviceStatus => {
      let entry = deviceMap.get(hostId);
      if (!entry) {
        entry = { hostId, activeCount: 0, needsYouCount: 0, recentCompletedCount: 0 };
        deviceMap.set(hostId, entry);
      }
      return entry;
    };

    if (ctx) {
      ensureDevice(ctx.hostId);
      for (const item of ctx.needsYou) {
        ensureDevice(item.hostId).needsYouCount += 1;
      }
      for (const item of ctx.inProgress) {
        ensureDevice(item.hostId).activeCount += 1;
      }
      for (const item of ctx.recentCompleted) {
        ensureDevice(item.hostId).recentCompletedCount += 1;
      }
    } else if (this.#workspace?.hostId) {
      ensureDevice(this.#workspace.hostId);
    }

    const notices: string[] = [];
    if (caps?.notices.length) {
      notices.push(...caps.notices);
    }
    if (this.#error) {
      notices.push(this.#error.message);
    }

    let status: PanelViewModel['status'] = 'ready';
    if (!this.#paired) {
      status = 'unpaired';
    } else if (this.#error) {
      status = 'error';
    } else if (caps?.degraded) {
      status = 'degraded';
    }

    const project = ctx
      ? {
          name: ctx.projectName,
          cwd: ctx.cwd,
          ...(ctx.branch ? { branch: ctx.branch } : {}),
          hostId: ctx.hostId,
        }
      : this.#workspace
        ? {
            name: this.#workspace.name ?? this.#workspace.id,
            cwd: this.#workspace.cwd,
            ...(this.#workspace.branch ? { branch: this.#workspace.branch } : {}),
            ...(this.#workspace.hostId ? { hostId: this.#workspace.hostId } : {}),
          }
        : null;

    const approvalJumpUrl =
      this.#lastDraft?.webUrl ??
      ctx?.webUrl ??
      this.#error?.fallbackWebUrl ??
      caps?.fallbackWebUrl ??
      null;

    const locateCwd = ctx?.cwd ?? this.#workspace?.cwd ?? null;
    const locateAvailable = Boolean(locateCwd && caps?.permissions.workspaceWrite);

    return {
      status,
      paired: this.#paired,
      loading: this.#loading,
      project,
      devices: Array.from(deviceMap.values()),
      needsYou: ctx?.needsYou ?? [],
      inProgress: ctx?.inProgress ?? [],
      recentCompleted: ctx?.recentCompleted ?? [],
      suggestions: ctx?.suggestions ?? [],
      draftComposer: {
        enabled: Boolean(this.#paired && ctx?.allowDrafts),
        title: this.#draftTitle,
        prompt: this.#draftPrompt,
        lastDraft: this.#lastDraft,
      },
      approvalJumpUrl,
      locate: {
        available: locateAvailable,
        cwd: locateCwd,
        located: this.#locateResult?.located ?? null,
        manualHint: this.#locateResult?.manualHint ?? null,
      },
      notices,
      error: this.#error,
      updatedAt: ctx?.updatedAt ?? null,
    };
  }

  renderHtml(): string {
    const model = this.renderModel();
    const safeJumpUrl = sanitizeHref(model.approvalJumpUrl);

    const noticeBannerHtml =
      model.notices.length > 0 || model.status !== 'ready'
        ? `<section class="mh-banner mh-banner-${escapeHtml(model.status)}" data-status="${escapeHtml(model.status)}">
  <div class="mh-banner-title">${escapeHtml(
    model.status === 'unpaired'
      ? '未配对或会话已重置 — 请在 MultiHarness Web 控制台完成授权配对'
      : model.status === 'degraded'
        ? 'Orca 能力受限（降级展示）'
        : model.status === 'error'
          ? '连接异常（可继续使用 Web 控制台）'
          : '提示',
  )}</div>
  ${
    model.notices.length > 0
      ? `<ul class="mh-notice-list">${model.notices
          .map((n) => `<li>${escapeHtml(n)}</li>`)
          .join('')}</ul>`
      : ''
  }
  ${
    safeJumpUrl
      ? `<a class="mh-web-link" href="${escapeHtml(safeJumpUrl)}" target="_blank" rel="noopener noreferrer">打开 Web 控制台审批与完整视图</a>`
      : ''
  }
</section>`
        : '';

    const projectHtml = model.project
      ? `<header class="mh-project">
  <div class="mh-project-name">${escapeHtml(model.project.name)}</div>
  <div class="mh-project-meta">
    <span class="mh-branch">${escapeHtml(model.project.branch ?? 'unknown-branch')}</span>
    <span class="mh-cwd">${escapeHtml(model.project.cwd)}</span>
  </div>
</header>`
      : `<header class="mh-project mh-project-empty">未检测到已关联项目</header>`;

    const devicesHtml =
      model.devices.length > 0
        ? `<section class="mh-devices">
  <h3>设备状态</h3>
  <ul>${model.devices
    .map(
      (d) =>
        `<li><span class="mh-host">${escapeHtml(d.hostId)}</span> · 需要你 ${d.needsYouCount} · 进行中 ${d.activeCount} · 最近完成 ${d.recentCompletedCount}</li>`,
    )
    .join('')}</ul>
</section>`
        : '';

    const renderList = (
      title: string,
      items: Array<{ id: string; primary: string; secondary: string }>,
      emptyText: string,
    ): string => `<section class="mh-section">
  <h3>${escapeHtml(title)} (${items.length})</h3>
  ${
    items.length > 0
      ? `<ul>${items
          .map(
            (item) =>
              `<li data-id="${escapeHtml(item.id)}"><strong>${escapeHtml(item.primary)}</strong> <span>${escapeHtml(item.secondary)}</span></li>`,
          )
          .join('')}</ul>`
      : `<p class="mh-empty">${escapeHtml(emptyText)}</p>`
  }
</section>`;

    const needsYouHtml = renderList(
      '需要你',
      model.needsYou.map((x) => ({
        id: x.id,
        primary: x.title,
        secondary: `${x.kind} · ${x.hostId} · ${x.source}`,
      })),
      '暂无待处理审批或输入',
    );

    const inProgressHtml = renderList(
      '进行中',
      model.inProgress.map((x) => ({
        id: x.id,
        primary: x.title,
        secondary: `${x.status} · ${x.hostId} · ${x.source}`,
      })),
      '暂无运行中任务',
    );

    const recentCompletedHtml = renderList(
      '最近完成',
      model.recentCompleted.map((x) => ({
        id: x.id,
        primary: x.title,
        secondary: `${x.hostId} · ${x.source} · ${x.updatedAt}`,
      })),
      '暂无最近完成记录',
    );

    const suggestionsHtml = renderList(
      '建议',
      model.suggestions.map((s) => ({
        id: s.id,
        primary: s.text,
        secondary: s.source,
      })),
      '暂无建议',
    );

    const safeDraftUrl = sanitizeHref(model.draftComposer.lastDraft?.webUrl ?? null);
    const draftHtml = `<section class="mh-draft">
  <h3>草稿（仅送往 Web 审批）</h3>
  ${
    model.draftComposer.enabled
      ? `<form class="mh-draft-form">
    <input type="text" name="title" value="${escapeHtml(model.draftComposer.title)}" placeholder="草稿标题" />
    <textarea name="prompt" placeholder="输入草稿内容（不会在此处直接执行）">${escapeHtml(model.draftComposer.prompt)}</textarea>
    <button type="submit">生成草稿并前往 Web 审批</button>
  </form>`
      : `<p class="mh-empty">当前工作区未启用草稿或尚未配对。</p>`
  }
  ${
    model.draftComposer.lastDraft && safeDraftUrl
      ? `<div class="mh-draft-created">已创建草稿 ${escapeHtml(model.draftComposer.lastDraft.draftId)}：<a href="${escapeHtml(safeDraftUrl)}" target="_blank" rel="noopener noreferrer">在 Web 控制台审阅与批准</a></div>`
      : ''
  }
</section>`;

    const locateHtml = `<section class="mh-locate">
  ${
    model.locate.cwd
      ? `<button type="button" data-action="locate-workspace"${model.locate.available ? '' : ' data-manual="true"'}>在 Orca 中定位目录</button>`
      : ''
  }
  ${
    model.locate.manualHint
      ? `<p class="mh-manual-hint">${escapeHtml(model.locate.manualHint)}</p>`
      : ''
  }
</section>`;

    const footerJumpHtml = safeJumpUrl
      ? `<footer class="mh-footer"><a class="mh-web-jump" href="${escapeHtml(safeJumpUrl)}" target="_blank" rel="noopener noreferrer">前往 Web 控制台</a></footer>`
      : '';

    return `<aside class="mh-orca-sidebar" data-paired="${model.paired ? 'true' : 'false'}">
  <div class="mh-title">MultiHarness 助理</div>
  ${noticeBannerHtml}
  ${projectHtml}
  ${devicesHtml}
  ${needsYouHtml}
  ${inProgressHtml}
  ${recentCompletedHtml}
  ${suggestionsHtml}
  ${draftHtml}
  ${locateHtml}
  ${footerJumpHtml}
</aside>`;
  }
}

import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  Input,
  KeyValue,
  Row,
  Separator,
  Stack,
  Text,
  Textarea,
  atom,
  h,
  on,
  plugin,
  read,
  set,
  shell,
  type JsonValue,
  type OrcaNode,
  type PanelContext,
} from 'orca';
import type { PanelViewModel, PluginRpcResponse } from './types.js';
import { OrcaSidebarPanel } from './panel.js';

const viewModelAtom = atom<PanelViewModel | null>(null);
const bindingIdAtom = atom<string>('');
const workerTokenAtom = atom<string>('');
const hubBaseUrlAtom = atom<string>('http://127.0.0.1:4311');
const draftTitleAtom = atom<string>('');
const draftPromptAtom = atom<string>('');
const feedbackAtom = atom<string>('');

const panelModel = new OrcaSidebarPanel({
  workerRequest: async req => {
    const raw = await plugin.request('multiharness.rpc', req as unknown as JsonValue);
    return raw as unknown as PluginRpcResponse;
  },
});

async function refreshContext(): Promise<void> {
  try {
    const vm = await panelModel.refresh();
    set(viewModelAtom, vm);
  } catch (err) {
    set(feedbackAtom, err instanceof Error ? err.message : String(err));
  }
}

async function handlePair(): Promise<void> {
  const bindingId = read(bindingIdAtom).trim();
  const workerToken = read(workerTokenAtom).trim();
  const hubBaseUrl = read(hubBaseUrlAtom).trim();
  if (!bindingId || !workerToken) {
    set(feedbackAtom, '请输入绑定 ID 与 Worker 令牌。');
    return;
  }
  try {
    const res = await panelModel.pair({
      bindingId,
      workerToken,
      ...(hubBaseUrl ? { hubBaseUrl } : {}),
    });
    set(workerTokenAtom, '');
    set(feedbackAtom, res.ok ? '已配对当前项目（仅内存保存）。' : res.error.message);
    await refreshContext();
  } catch (err) {
    set(feedbackAtom, err instanceof Error ? err.message : String(err));
  }
}

async function handleCreateDraft(): Promise<void> {
  const title = read(draftTitleAtom).trim();
  const prompt = read(draftPromptAtom).trim();
  if (!prompt) {
    set(feedbackAtom, '请输入交接草稿内容。');
    return;
  }
  try {
    const res = await panelModel.submitDraft(title, prompt);
    if (res.ok && res.action === 'create_draft') {
      set(draftPromptAtom, '');
      set(feedbackAtom, `草稿 ${res.data.draftId} 已创建，请点击打开 Web 继续。`);
    } else if (!res.ok) {
      set(feedbackAtom, res.error.message);
    }
    set(viewModelAtom, panelModel.renderModel());
  } catch (err) {
    set(feedbackAtom, err instanceof Error ? err.message : String(err));
  }
}

async function handleOpenWeb(url: string): Promise<void> {
  try {
    await shell.openExternal(url);
  } catch (err) {
    set(feedbackAtom, err instanceof Error ? err.message : String(err));
  }
}

async function handleLocate(): Promise<void> {
  try {
    const res = await panelModel.onLocateClick();
    if (res.ok && res.action === 'locate_workspace') {
      set(
        feedbackAtom,
        res.data.located
          ? `已定位目录：${res.data.cwd}`
          : (res.data.manualHint ?? `请在 Orca 中手动打开：${res.data.cwd}`),
      );
    } else if (!res.ok) {
      set(feedbackAtom, res.error.message);
    }
    set(viewModelAtom, panelModel.renderModel());
  } catch (err) {
    set(feedbackAtom, err instanceof Error ? err.message : String(err));
  }
}

export function setup(ctx: PanelContext): void {
  try {
    ctx.subscriptions.push(
      on('workspace.changed', () => {
        panelModel.onProjectChanged();
        set(feedbackAtom, '工作区已切换，已清空旧项目上下文。');
        void panelModel.unpair().then(() => refreshContext()).catch(() => {});
      }),
    );
  } catch {
    // workspace:read event subscription is optional when capability is withheld
  }
  void refreshContext();
}

export default function MultiHarnessSidebarPanel(): OrcaNode {
  const vm = read(viewModelAtom) ?? panelModel.renderModel();
  const feedback = read(feedbackAtom);

  const tone =
    vm.status === 'ready'
      ? 'success'
      : vm.status === 'degraded'
        ? 'warning'
        : vm.status === 'error'
          ? 'danger'
          : 'neutral';

  const statusLabel =
    vm.status === 'ready'
      ? '已配对（只读）'
      : vm.status === 'degraded'
        ? '只读降级'
        : vm.status === 'error'
          ? '异常'
          : '未配对';

  return h(
    Stack,
    { gap: 'md' },
    h(
      Row,
      { justify: 'between', align: 'center' },
      h(Heading, { level: 2 }, 'MultiHarness 助理'),
      h(Badge, { tone }, statusLabel),
    ),
    feedback ? h(Callout, { tone: 'neutral', title: '状态提示' }, feedback) : null,
    vm.notices.length > 0
      ? h(Callout, { tone: 'warning', title: '环境提示' }, vm.notices.join('；'))
      : null,
    vm.project
      ? h(
          Card,
          { title: vm.project.name, description: vm.project.cwd || 'Orca 当前项目' },
          h(KeyValue, {
            items: [
              { label: '分支', value: vm.project.branch ?? '—', code: true },
              { label: '主机', value: vm.project.hostId ?? 'local', code: true },
              { label: '待审批', value: vm.needsYou.length },
              { label: '进行中', value: vm.inProgress.length },
            ],
          }),
        )
      : h(EmptyState, {
          title: '等待项目配对',
          description: '在 Web 控制台生成一次性配对票据后绑定本右侧栏，仅提供只读摘要与草稿交接。',
          icon: 'blocks',
        }),
    !vm.paired
      ? h(
          Card,
          { title: '配对当前项目' },
          h(
            Stack,
            { gap: 'sm' },
            h(Input, {
              label: '绑定 ID',
              value: read(bindingIdAtom),
              placeholder: 'bind-...',
              onChange: (v: string) => set(bindingIdAtom, v),
            }),
            h(Input, {
              label: 'Worker 令牌',
              type: 'password',
              value: read(workerTokenAtom),
              placeholder: '一次性交换的 Worker 令牌',
              onChange: (v: string) => set(workerTokenAtom, v),
            }),
            h(Input, {
              label: 'Hub 地址',
              value: read(hubBaseUrlAtom),
              onChange: (v: string) => set(hubBaseUrlAtom, v),
            }),
            h(
              Row,
              { gap: 'sm' },
              h(Button, { variant: 'solid', onPress: handlePair }, '配对并刷新'),
              h(Button, { variant: 'outline', onPress: refreshContext }, '刷新'),
            ),
          ),
        )
      : h(
          Card,
          { title: 'Web 交接草稿' },
          h(
            Stack,
            { gap: 'sm' },
            h(Input, {
              label: '标题（可选）',
              value: read(draftTitleAtom),
              onChange: (v: string) => set(draftTitleAtom, v),
            }),
            h(Textarea, {
              label: '交接内容',
              rows: 3,
              value: read(draftPromptAtom),
              placeholder: '草稿仅传 draftId 至 Web 控制台审批发送…',
              onChange: (v: string) => set(draftPromptAtom, v),
            }),
            h(
              Row,
              { gap: 'sm', wrap: true },
              h(
                Button,
                { variant: 'solid', disabled: !vm.draftComposer.enabled, onPress: handleCreateDraft },
                '生成交接草稿',
              ),
              h(Button, { variant: 'outline', onPress: refreshContext }, '刷新上下文'),
              h(Button, { variant: 'ghost', onPress: handleLocate }, '定位目录'),
            ),
          ),
        ),
    h(Separator, {}),
    vm.approvalJumpUrl
      ? h(
          Button,
          {
            variant: 'outline',
            icon: 'open-external',
            onPress: () => handleOpenWeb(vm.approvalJumpUrl!),
          },
          '在 Web 控制台继续',
        )
      : h(Text, { muted: true, size: 'sm' }, '未配置可用回环 Web 地址'),
  );
}

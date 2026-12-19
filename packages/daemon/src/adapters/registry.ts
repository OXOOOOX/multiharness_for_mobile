import type { DetectedHarness, HarnessKind } from '@multiharness/protocol';
import type { HarnessAdapter } from './base.js';
import { CodexAdapter } from './codex.js';
import { DeepSeekAdapter } from './deepseek.js';
import { GeminiAdapter, discoverGeminiModels } from './gemini.js';
import { AntigravityCliAdapter, discoverAntigravityModels } from './antigravityCli.js';
import { discoverCodexModels } from './codexModels.js';
import { discoverDeepSeekModels } from './deepseekModels.js';
import { HarnessRemoteAdapter, type HarnessRemoteConfig } from './harnessRemote.js';
import { SimulatorAdapter } from './simulator.js';

export class AdapterRegistry {
  private readonly adapters = new Map<HarnessKind, HarnessAdapter>();
  private readonly harnessRemoteAdapter: HarnessRemoteAdapter;

  constructor(harnessRemoteConfig: HarnessRemoteConfig = {}) {
    this.harnessRemoteAdapter = new HarnessRemoteAdapter(harnessRemoteConfig);
    this.register(new DeepSeekAdapter());
    this.register(new CodexAdapter());
    this.register(new GeminiAdapter());
    this.register(new AntigravityCliAdapter());
    this.register(this.harnessRemoteAdapter);
    this.register(new SimulatorAdapter());
  }

  register(adapter: HarnessAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: HarnessKind): HarnessAdapter {
    const found = this.adapters.get(kind);
    if (!found) {
      throw new Error(`Unsupported harness: ${kind}`);
    }
    return found;
  }

  getHarnessRemoteAdapter(): HarnessRemoteAdapter {
    return this.harnessRemoteAdapter;
  }

  async detectAll(): Promise<DetectedHarness[]> {
    const list = Array.from(this.adapters.values());
    return Promise.all(list.map((adapter) => adapter.detect()));
  }

  // Only the Hub plans jobs. Do not start extra discovery processes on workers.
  async detectForHub(previous?: DetectedHarness[]): Promise<DetectedHarness[]> {
    const discover = {
      codex: discoverCodexModels,
      gemini: discoverGeminiModels,
      deepseek: discoverDeepSeekModels,
      antigravity: discoverAntigravityModels,
    };
    return Promise.all([...this.adapters.values()].map(async adapter => {
      const old = previous?.find(h => h.kind === adapter.kind);
      const kind = adapter.kind;
      if (kind !== 'codex' && kind !== 'gemini' && kind !== 'deepseek' && kind !== 'antigravity') return old ?? adapter.detect();
      const h = await adapter.detect();
      if (!h.available || !h.binaryPath) return h;
      try {
        const assistantModels = await discover[kind](h.binaryPath);
        return { ...h, assistantModels };
      } catch {
        // Isolate transient catalog failures to this client. Don't report CLI
        // diagnostics that may contain private account or configuration data.
        return { ...h, available: false, note: '暂时无法读取模型列表，稍后将自动重试。' };
      }
    }));
  }
}

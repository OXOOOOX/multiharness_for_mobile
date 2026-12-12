import type { DetectedHarness, HarnessKind } from '@multiharness/protocol';
import type { HarnessAdapter } from './base.js';
import { CodexAdapter } from './codex.js';
import { DeepSeekAdapter } from './deepseek.js';
import { GeminiAdapter } from './gemini.js';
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
}

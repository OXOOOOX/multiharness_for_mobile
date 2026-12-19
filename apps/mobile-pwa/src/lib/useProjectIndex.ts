import { useCallback, useEffect, useRef, useState } from 'react';
import {
  directoryKey,
  type HostInfo,
  type ProjectDirectory,
  type ProjectGroup,
  type SessionSummary,
} from '@multiharness/protocol';
import type { MultiHarnessApi } from './api';
import {
  collectProjects,
  here,
  sourcesFor,
  uniqueDirs,
  type Checkout,
  type Discovered,
  type Inspection,
  type Source,
} from './projects';

export function errorMessage(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

// Host heartbeats replace otherwise identical objects. Derive the request keys from
// stable inputs only, so streaming a turn never spawns another round of CLIs.
async function pool<T>(items: T[], signal: AbortSignal, run: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, items.length) }, async () => {
    while (!signal.aborted && next < items.length) await run(items[next++]);
  }));
}

export type Page = {
  source: Source;
  dirs?: ProjectDirectory[];
  entries?: Discovered[];
  nextCursor?: string;
  error?: string;
  lastSuccessAt?: string;
  pending: boolean;
};

function usePages(api: MultiHarnessApi, sources: Source[], mode: 'projects' | 'list', refresh: number) {
  const key = JSON.stringify(sources);
  const [pages, setPages] = useState<Map<string, Page>>(new Map());
  const [controller, setController] = useState<AbortController>();
  const [lastScanAt, setLastScanAt] = useState<string | undefined>();

  async function fetchPage(source: Source, signal: AbortSignal, previous?: Page) {
    const { hostId, cwd, harness, remoteAgentId } = source;
    const id = JSON.stringify(source);
    const cursor = previous?.nextCursor;
    const update = (data: Partial<Page>) => {
      if (!signal.aborted) {
        setPages(prev => new Map(prev).set(id, { source, pending: false, ...data }));
      }
    };
    try {
      if (mode === 'projects') {
        const page = harness === 'harness_remote'
          ? await api.bridgeSessions({ hostId, cwd, remoteAgentId: remoteAgentId!, action: 'projects', cursor }, signal)
          : await api.native({ hostId, cwd, harness, action: 'projects', cursor }, signal);
        const now = new Date().toISOString();
        update({
          dirs: uniqueDirs([...(previous?.dirs ?? []), ...(page.projectDirs ?? []).map(c => ({ hostId, cwd: c }))]),
          nextCursor: page.nextCursor,
          lastSuccessAt: now,
        });
        if (!signal.aborted) setLastScanAt(now);
      } else {
        const page = harness === 'harness_remote'
          ? await api.bridgeSessions({ hostId, cwd, remoteAgentId: remoteAgentId!, action: 'list', cursor }, signal)
          : await api.native({ hostId, cwd, harness, action: 'list', cursor }, signal);
        const now = new Date().toISOString();
        const entries = (page.entries ?? [])
          .filter(d => directoryKey({ hostId, cwd: d.cwd }) === directoryKey(source))
          .map(d => ({ ...d, ...source }));
        update({
          entries: [...(previous?.entries ?? []), ...entries],
          nextCursor: page.nextCursor,
          lastSuccessAt: now,
        });
        if (!signal.aborted) setLastScanAt(now);
      }
    } catch (e) {
      // Preserve previously discovered entries as stale when a source goes offline/errors.
      update({
        ...previous,
        entries: previous?.entries?.map(entry => ({ ...entry, stale: true })),
        pending: false,
        error: errorMessage(e),
      });
    }
  }

  useEffect(() => {
    const requests: Source[] = JSON.parse(key);
    const control = new AbortController();
    setController(control);
    setPages(prev => new Map(requests.map(s => {
      const id = JSON.stringify(s);
      return [id, { ...prev.get(id), source: s, error: undefined, pending: true }];
    })));
    const timer = setTimeout(() => void pool(requests, control.signal, s => fetchPage(s, control.signal)), 120);
    return () => {
      clearTimeout(timer);
      control.abort();
    };
  }, [api, key, mode, refresh]);

  function loadMore(page: Page) {
    if (!controller || controller.signal.aborted || page.pending) return;
    setPages(prev => new Map(prev).set(JSON.stringify(page.source), { ...page, pending: true }));
    void fetchPage(page.source, controller.signal, page);
  }

  const visible = Array.from(pages.values());
  return { visible, loadMore, pending: visible.some(p => p.pending), lastScanAt };
}

export function useProjectIndex(
  api: MultiHarnessApi,
  hosts: HostInfo[],
  sessions: SessionSummary[],
  groups: ProjectGroup[],
  connected: boolean,
  refresh: number,
  watching: ProjectDirectory[] = [],
) {
  const [autoRefresh, setAutoRefresh] = useState(0);
  const prevConnectedRef = useRef(connected);
  const prevOnlineHostsRef = useRef<string>('');
  const lastAutoAtRef = useRef(0);

  // Bounded coalesced auto-scan on Hub reconnect or Spoke host reconnect.
  const onlineHostKey = hosts
    .filter(h => h.online)
    .map(h => h.hostId)
    .sort()
    .join(',');

  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    const prevOnline = new Set(prevOnlineHostsRef.current.split(',').filter(Boolean));
    prevConnectedRef.current = connected;
    prevOnlineHostsRef.current = onlineHostKey;

    if (!connected) return;
    const reconnectedHub = !wasConnected && connected;
    const reconnectedHost = onlineHostKey
      .split(',')
      .filter(Boolean)
      .some(id => !prevOnline.has(id));
    if (!reconnectedHub && !reconnectedHost) return;

    const now = Date.now();
    if (now - lastAutoAtRef.current < 3000) return;
    lastAutoAtRef.current = now;
    const timer = window.setTimeout(() => setAutoRefresh(r => r + 1), 250);
    return () => window.clearTimeout(timer);
  }, [connected, onlineHostKey]);

  const effectiveRefresh = refresh + autoRefresh;
  const defaults = hosts.flatMap(h => h.mode !== 'hub-only' && h.nativeCwd ? [{ hostId: h.hostId, cwd: h.nativeCwd }] : []);
  const discovery = hosts.flatMap(host => !connected || !host.online || !host.nativeCwd ? [] :
    host.harnesses.flatMap<Source>(h => h.acp && (h.kind === 'codex' || h.kind === 'gemini' || h.kind === 'deepseek' || h.kind === 'antigravity')
      ? [{ hostId: host.hostId, cwd: host.nativeCwd!, harness: h.kind }] : []).concat((host.harnessRemoteAgents ?? []).map(a => ({
        hostId: host.hostId, cwd: host.nativeCwd!, harness: 'harness_remote' as const, remoteAgentId: a.id,
      }))));
  const hints = usePages(api, discovery, 'projects', effectiveRefresh);
  const dirs = uniqueDirs([
    ...defaults,
    ...groups.flatMap(g => g.members),
    ...watching,
    ...sessions.map(s => here(s)),
    ...hints.visible.flatMap(p => p.dirs ?? []),
  ]);
  const online = new Set(hosts.filter(h => connected && h.online).map(h => h.hostId));
  const requests = JSON.stringify(dirs.filter(d => online.has(d.hostId)).sort((a, b) => directoryKey(a).localeCompare(directoryKey(b))));
  const [inspections, setInspections] = useState(new Map<string, Inspection>());
  const [checking, setChecking] = useState(false);

  // Discovery sources finish at different times. Reuse completed checks for this
  // refresh instead of running status again on every previously found workspace.
  const cache = useRef(new Map<string, Inspection>());
  useEffect(() => { cache.current = new Map(); }, [api, effectiveRefresh]);
  useEffect(() => {
    const control = new AbortController();
    const { signal } = control;
    const targets: ProjectDirectory[] = JSON.parse(requests);
    const known = cache.current;
    const keys = new Set(targets.map(directoryKey));
    for (const k of known.keys()) if (!keys.has(k)) known.delete(k);
    const unchecked = targets.filter(d => !known.has(directoryKey(d)));
    setChecking(!!unchecked.length);
    const timer = setTimeout(async () => {
      await pool(unchecked, signal, async d => {
        try {
          const info = await api.project({ ...d, action: 'inspect' }, signal);
          if (!signal.aborted) known.set(directoryKey(d), { info });
        } catch (e) {
          if (!signal.aborted) known.set(directoryKey(d), { error: errorMessage(e) });
        }
      });
      if (!signal.aborted) { setInspections(new Map(known)); setChecking(false); }
    }, 100);
    return () => { clearTimeout(timer); control.abort(); };
  }, [requests, api, effectiveRefresh]);

  const projects = collectProjects(dirs, groups, sessions, inspections);
  return { projects, hints, checking };
}

export function useDiscovered(
  api: MultiHarnessApi,
  hosts: HostInfo[],
  workspaces: Checkout[],
  connected: boolean,
  refresh: number,
  projectKey?: string,
) {
  const [autoRefresh, setAutoRefresh] = useState(0);
  const lastTriggerRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  const prevConnectedRef = useRef(connected);
  const prevOnlineHostsRef = useRef('');

  const sources = connected ? sourcesFor(hosts, workspaces) : [];
  const onlineHostKey = workspaces
    .map(w => w.hostId)
    .filter(id => hosts.some(h => h.hostId === id && h.online))
    .sort()
    .join(',');

  // Coalesced auto-scan on project open or relevant host reconnect.
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    const prevOnline = new Set(prevOnlineHostsRef.current.split(',').filter(Boolean));
    prevConnectedRef.current = connected;
    prevOnlineHostsRef.current = onlineHostKey;

    if (!connected || !sources.length) return;
    const scopeKey = `${projectKey ?? ''}|${onlineHostKey}`;
    const reconnected = (!wasConnected && connected) ||
      onlineHostKey.split(',').filter(Boolean).some(id => !prevOnline.has(id));
    const openedNewProject = scopeKey !== lastTriggerRef.current.key;

    if (!openedNewProject && !reconnected) return;
    const now = Date.now();
    if (!openedNewProject && now - lastTriggerRef.current.at < 3000) return;

    lastTriggerRef.current = { key: scopeKey, at: now };
    if (openedNewProject) return; // usePages already scans when `sources` changes on project open.

    const timer = window.setTimeout(() => setAutoRefresh(r => r + 1), 200);
    return () => window.clearTimeout(timer);
  }, [connected, projectKey, onlineHostKey, sources.length]);

  const scanNow = useCallback(() => {
    setAutoRefresh(r => r + 1);
  }, []);

  const pages = usePages(api, sources, 'list', refresh + autoRefresh);
  return {
    ...pages,
    scanNow,
    entries: pages.visible.flatMap(p => p.entries ?? []),
  };
}

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type DaemonMode = 'hub' | 'hub-only' | 'spoke';

export interface FeatureFlags {
  orcaReadOnly: boolean;
  nativeObserve: boolean;
  orcaPlugin: boolean;
  orcaDrafts: boolean;
  orcaDirectSend: boolean;
  desktopUserSession: boolean;
}

export interface DaemonConfig {
  port: number;
  host: string;
  dataDir: string;
  pwaDir: string;
  token: string;
  noAuth: boolean;
  desktop: boolean;
  tunnelPort?: number;
  fallbackHub?: string;
  nativeRoot?: string;
  nativeCwd?: string;
  hostId: string;
  hostName: string;
  hubUrl?: string;
  mode: DaemonMode;
  lanAddresses: string[];
  harnessRemoteUrl?: string;
  harnessRemoteUser?: string;
  harnessRemotePass?: string;
  orcaBin?: string;
  proxy?: string;
  proxySummary?: string;
  features: FeatureFlags;
}

export interface PersistedIdentity {
  hostId: string;
  token: string;
}

export function getLanAddresses(): string[] {
  const nets = os.networkInterfaces();
  const result: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        result.push(info.address);
      }
    }
  }
  return result;
}

function sanitizeHostId(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return cleaned || 'host';
}

function loadOrCreateIdentity(dataDir: string, hostName: string): PersistedIdentity {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const cfgFile = path.join(dataDir, 'identity.json');
  if (fs.existsSync(cfgFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as Partial<PersistedIdentity>;
      if (parsed.hostId && parsed.token) {
        return { hostId: parsed.hostId, token: parsed.token };
      }
    } catch {
      // Regenerate below if corrupted
    }
  }
  const suffix = crypto.randomBytes(2).toString('hex');
  const identity: PersistedIdentity = {
    hostId: `${sanitizeHostId(hostName)}-${suffix}`,
    token: crypto.randomBytes(16).toString('hex'),
  };
  fs.writeFileSync(cfgFile, JSON.stringify(identity, null, 2), { mode: 0o600 });
  return identity;
}

export interface ParseConfigOverrides {
  port?: number;
  host?: string;
  dataDir?: string;
  pwaDir?: string;
  token?: string;
  noAuth?: boolean;
  desktop?: boolean;
  tunnelPort?: number;
  fallbackHub?: string;
  nativeRoot?: string;
  nativeCwd?: string;
  hostId?: string;
  hostName?: string;
  hubUrl?: string;
  mode?: DaemonMode;
  harnessRemoteUrl?: string;
  harnessRemoteUser?: string;
  harnessRemotePass?: string;
  orcaBin?: string;
  proxy?: string;
  proxySummary?: string;
  features?: Partial<FeatureFlags>;
}

export function parseDaemonConfig(
  argv: string[] = process.argv.slice(2),
  overrides: ParseConfigOverrides = {},
): DaemonConfig {
  const args = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith('--')) continue;
    const eq = item.indexOf('=');
    if (eq !== -1) {
      args.set(item.slice(2, eq), item.slice(eq + 1));
    } else {
      const key = item.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args.set(key, next);
        i++;
      } else {
        args.set(key, true);
      }
    }
  }

  const defaultDataDir = path.resolve(
    (args.get('data-dir') as string) ||
      overrides.dataDir ||
      process.env.MULTIHARNESS_DATA_DIR ||
      path.join(process.cwd(), '.multiharness'),
  );
  const hostName =
    (args.get('name') as string) ||
    overrides.hostName ||
    process.env.MULTIHARNESS_HOST_NAME ||
    os.hostname();
  const identity = loadOrCreateIdentity(defaultDataDir, hostName);

  const hubUrl =
    (args.get('hub') as string) ||
    overrides.hubUrl ||
    process.env.MULTIHARNESS_HUB_URL ||
    undefined;

  const rawMode =
    (args.get('mode') as string) ||
    overrides.mode ||
    process.env.MULTIHARNESS_MODE ||
    (hubUrl ? 'spoke' : 'hub');

  const mode: DaemonMode =
    rawMode === 'hub-only' || rawMode === 'spoke' || rawMode === 'hub'
      ? rawMode
      : hubUrl
        ? 'spoke'
        : 'hub';

  const portRaw =
    (args.get('port') as string) ||
    (overrides.port !== undefined ? String(overrides.port) : undefined) ||
    process.env.PORT ||
    '4310';
  const port = Number.parseInt(portRaw, 10);

  const defaultPwaDir = path.resolve(
    (args.get('pwa-dir') as string) ||
      overrides.pwaDir ||
      process.env.MULTIHARNESS_PWA_DIR ||
      path.resolve(import.meta.dirname, '../../../apps/mobile-pwa/dist'),
  );

  const token =
    (args.get('token') as string) ||
    overrides.token ||
    process.env.MULTIHARNESS_TOKEN ||
    identity.token;

  const noAuth = Boolean(
    args.get('no-auth') || overrides.noAuth || process.env.MULTIHARNESS_NO_AUTH === '1',
  );

  const harnessRemoteUrl =
    (args.get('harness-remote') as string) ||
    overrides.harnessRemoteUrl ||
    process.env.HARNESS_REMOTE_URL ||
    undefined;

  const harnessRemoteUser =
    (args.get('hr-user') as string) ||
    overrides.harnessRemoteUser ||
    process.env.HARNESS_REMOTE_USER ||
    'harness';

  const harnessRemotePass =
    (args.get('hr-pass') as string) ||
    overrides.harnessRemotePass ||
    process.env.HARNESS_REMOTE_PASS ||
    undefined;

  const desktop = mode === 'hub' && Boolean(args.get('desktop') || overrides.desktop);
  if (desktop && noAuth) throw new Error('桌面模式需要为设备通道启用认证。');
  if (mode === 'spoke' && !hubUrl) throw new Error('Spoke 需要通过 --hub 指定 Hub 的 WebSocket 地址。');
  const tunnelPort = args.has('tunnel-port') ? Number(args.get('tunnel-port')) : overrides.tunnelPort;
  if (tunnelPort !== undefined && (!desktop || !Number.isInteger(tunnelPort) || tunnelPort < 0 ||
      tunnelPort > 65535 || args.get('tunnel-port') === true)) {
    throw new Error('请在桌面模式下为 --tunnel-port 指定有效的本机端口。');
  }
  const fallbackHub = (args.get('fallback-hub') as string) || overrides.fallbackHub;
  if (fallbackHub) {
    const target = new URL(fallbackHub);
    if (mode !== 'spoke' || !['ws:', 'wss:'].includes(target.protocol) ||
        !['127.0.0.1', '[::1]'].includes(target.hostname) || target.pathname !== '/ws/daemon' ||
        target.username || target.password || target.search || target.hash) {
      throw new Error('--fallback-hub 需要指向本机隧道的 /ws/daemon。');
    }
  }

  const root = (args.get('root') as string) || overrides.nativeRoot || process.env.MULTIHARNESS_NATIVE_ROOT;
  const directory = (args.get('native-cwd') as string) || overrides.nativeCwd || process.env.MULTIHARNESS_NATIVE_CWD || root;
  const orcaBin = (args.get('orca-bin') as string) || overrides.orcaBin || process.env.ORCA_BIN || undefined;
  const proxy = (args.get('proxy') as string) || overrides.proxy || process.env.MULTIHARNESS_PROXY || undefined;
  const orcaPlugin = Boolean(
    overrides.features?.orcaPlugin ?? (args.get('enable-orca-plugin') || process.env.MULTIHARNESS_ENABLE_ORCA_PLUGIN === '1'),
  );
  const desktopUserSession = orcaPlugin || Boolean(
    overrides.features?.desktopUserSession ?? (args.get('require-web-session') || process.env.MULTIHARNESS_REQUIRE_WEB_SESSION === '1'),
  );
  const features: FeatureFlags = {
    orcaReadOnly: Boolean(
      overrides.features?.orcaReadOnly ?? (args.get('enable-orca') || process.env.MULTIHARNESS_ENABLE_ORCA === '1'),
    ),
    nativeObserve: Boolean(
      overrides.features?.nativeObserve ?? (args.get('enable-observe') || process.env.MULTIHARNESS_ENABLE_OBSERVE === '1'),
    ),
    orcaPlugin,
    orcaDrafts: Boolean(
      overrides.features?.orcaDrafts ?? (args.get('enable-orca-drafts') || process.env.MULTIHARNESS_ENABLE_ORCA_DRAFTS === '1'),
    ),
    orcaDirectSend: false,
    desktopUserSession,
  };
  return {
    desktop,
    nativeRoot: root ? fs.realpathSync.native(root) : undefined,
    nativeCwd: fs.realpathSync.native(directory || process.cwd()),
    tunnelPort,
    fallbackHub,
    port: Number.isFinite(port) ? port : 4310,
    host: (args.get('host') as string) || overrides.host || process.env.HOST || '0.0.0.0',
    dataDir: defaultDataDir,
    pwaDir: defaultPwaDir,
    token,
    noAuth,
    hostId: overrides.hostId || (args.get('host-id') as string) || identity.hostId,
    hostName,
    hubUrl,
    mode,
    lanAddresses: getLanAddresses(),
    harnessRemoteUrl,
    harnessRemoteUser,
    harnessRemotePass,
    orcaBin,
    proxy,
    proxySummary: overrides.proxySummary,
    features,
  };
}

function normalizeProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!['http:', 'https:', 'socks:', 'socks5:'].includes(parsed.protocol) || !parsed.hostname) return null;
    return parsed.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

export function parseMacScutilProxy(stdout: string): string | null {
  const fields = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (match) fields.set(match[1], match[2]);
  }
  if (fields.get('HTTPSEnable') === '1' && fields.get('HTTPSProxy') && fields.get('HTTPSPort')) {
    return normalizeProxyUrl(`http://${fields.get('HTTPSProxy')}:${fields.get('HTTPSPort')}`);
  }
  if (fields.get('HTTPEnable') === '1' && fields.get('HTTPProxy') && fields.get('HTTPPort')) {
    return normalizeProxyUrl(`http://${fields.get('HTTPProxy')}:${fields.get('HTTPPort')}`);
  }
  return null;
}

export function parseWindowsRegProxy(stdout: string): { enabled: boolean; server?: string } {
  let enabled = false;
  let rawServer = '';
  for (const line of stdout.split(/\r?\n/)) {
    const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(line);
    if (enableMatch) {
      enabled = Number(enableMatch[1]) === 1;
      continue;
    }
    const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+?)\s*$/i.exec(line);
    if (serverMatch) {
      rawServer = serverMatch[1].trim();
    }
  }
  if (!rawServer) return { enabled };
  let picked = rawServer;
  if (rawServer.includes('=')) {
    const entries = new Map<string, string>();
    for (const part of rawServer.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) entries.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim());
    }
    picked = entries.get('https') || entries.get('http') || entries.get('socks') || '';
  }
  const server = normalizeProxyUrl(picked) ?? undefined;
  return { enabled, ...(server ? { server } : {}) };
}

export function sanitizeProxySummary(
  proxyUrl: string,
  source: 'env' | 'system' | 'arg',
): string {
  const sourceLabel = source === 'arg' ? '参数指定' : source === 'env' ? '环境变量' : '系统代理';
  try {
    const parsed = new URL(normalizeProxyUrl(proxyUrl) ?? proxyUrl);
    const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return `${hostPort} (${sourceLabel})`;
  } catch {
    return sourceLabel;
  }
}

export function mergeNoProxy(existing: string | undefined, extraHosts: string[]): string {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const clean = value.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(clean);
  };
  for (const item of (existing ?? '').split(',')) add(item);
  for (const base of ['localhost', '127.0.0.1', '::1', '.local']) add(base);
  for (const host of extraHosts) add(host);
  return result.join(',');
}

export function describeProxyEnv(env: NodeJS.ProcessEnv = process.env): string {
  const active = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  return active ? sanitizeProxySummary(active, 'env') : '直连';
}

function isTcpPortOpen(host: string, port: number, timeoutMs = 250): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export async function bootstrapProxyEnvironment(options: {
  hubUrl?: string;
  fallbackHub?: string;
  explicitProxy?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probeSystemProxy?: () => Promise<string | null>;
} = {}): Promise<string> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const extraHosts: string[] = [];
  for (const urlStr of [options.hubUrl, options.fallbackHub]) {
    if (!urlStr) continue;
    try {
      const hostname = new URL(urlStr).hostname.replace(/^\[|\]$/g, '');
      if (hostname) extraHosts.push(hostname);
    } catch {
      // Ignore malformed optional URLs.
    }
  }

  let activeProxy: string | null = null;
  let source: 'env' | 'system' | 'arg' = 'env';

  if (options.explicitProxy) {
    const normalized = normalizeProxyUrl(options.explicitProxy);
    if (normalized) {
      env.HTTP_PROXY = normalized;
      env.HTTPS_PROXY = normalized;
      activeProxy = normalized;
      source = 'arg';
    }
  } else if (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy) {
    activeProxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || null;
    source = 'env';
  } else if (env.MULTIHARNESS_NO_AUTO_PROXY !== '1') {
    let detected: string | null = null;
    try {
      if (options.probeSystemProxy) {
        detected = await options.probeSystemProxy();
      } else if (platform === 'darwin') {
        const { stdout } = await execFileAsync('/usr/sbin/scutil', ['--proxy'], {
          timeout: 1500,
          windowsHide: true,
        });
        detected = parseMacScutilProxy(stdout);
      } else if (platform === 'win32') {
        const { stdout } = await execFileAsync(
          'reg',
          ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
          { timeout: 1500, windowsHide: true },
        );
        const parsed = parseWindowsRegProxy(stdout);
        if (parsed.enabled && parsed.server) {
          detected = parsed.server;
        } else if (parsed.server) {
          const url = new URL(parsed.server);
          const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
          if (['127.0.0.1', 'localhost'].includes(url.hostname.toLowerCase()) && Number.isInteger(port)) {
            if (await isTcpPortOpen(url.hostname, port)) {
              detected = parsed.server;
            }
          }
        }
      }
    } catch {
      detected = null;
    }
    const normalized = detected ? normalizeProxyUrl(detected) : null;
    if (normalized) {
      env.HTTP_PROXY = normalized;
      env.HTTPS_PROXY = normalized;
      activeProxy = normalized;
      source = 'system';
    }
  }

  if (activeProxy) {
    const mergedNoProxy = mergeNoProxy(env.NO_PROXY || env.no_proxy, extraHosts);
    env.NO_PROXY = mergedNoProxy;
    env.no_proxy = mergedNoProxy;
    return sanitizeProxySummary(activeProxy, source);
  }
  return '直连';
}

export interface NetworkCheckTarget {
  name: string;
  ok: boolean;
  status?: number;
  latencyMs: number;
  error?: string;
}

export interface NetworkCheckResult {
  ok: boolean;
  proxySummary: string;
  checkedAt: string;
  targets: NetworkCheckTarget[];
}

function probeHttpsViaProxy(
  targetHost: string,
  proxyUrl: string,
  timeoutMs = 4000,
): Promise<NetworkCheckTarget> {
  const started = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: Omit<NetworkCheckTarget, 'name' | 'latencyMs'>) => {
      if (settled) return;
      settled = true;
      resolve({ name: targetHost, latencyMs: Math.round(performance.now() - started), ...res });
    };
    let parsed: URL;
    try {
      parsed = new URL(normalizeProxyUrl(proxyUrl) ?? proxyUrl);
    } catch {
      finish({ ok: false, error: '无效代理地址' });
      return;
    }
    const headers: Record<string, string> = { Host: `${targetHost}:443` };
    if (parsed.username || parsed.password) {
      const auth = Buffer.from(
        `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`,
      ).toString('base64');
      headers['Proxy-Authorization'] = `Basic ${auth}`;
    }
    const req = http.request({
      host: parsed.hostname,
      port: Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80)),
      method: 'CONNECT',
      path: `${targetHost}:443`,
      headers,
      timeout: timeoutMs,
    });
    req.once('connect', (res, socket) => {
      socket.destroy();
      const status = res.statusCode ?? 0;
      finish({ ok: status >= 200 && status < 300, status, ...(status >= 400 ? { error: `Proxy HTTP ${status}` } : {}) });
    });
    req.once('timeout', () => {
      req.destroy();
      finish({ ok: false, error: '代理连接超时' });
    });
    req.once('error', (err) => {
      finish({ ok: false, error: err.message.slice(0, 120) });
    });
    req.end();
  });
}

function probeHttpsDirect(targetHost: string, timeoutMs = 4000): Promise<NetworkCheckTarget> {
  const started = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: Omit<NetworkCheckTarget, 'name' | 'latencyMs'>) => {
      if (settled) return;
      settled = true;
      resolve({ name: targetHost, latencyMs: Math.round(performance.now() - started), ...res });
    };
    const req = https.request(
      { host: targetHost, port: 443, method: 'HEAD', path: '/', timeout: timeoutMs },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        finish({ ok: status > 0 && status < 500, status });
      },
    );
    req.once('timeout', () => {
      req.destroy();
      finish({ ok: false, error: '直连超时' });
    });
    req.once('error', (err) => {
      finish({ ok: false, error: err.message.slice(0, 120) });
    });
    req.end();
  });
}

export async function checkOutboundNetwork(
  env: NodeJS.ProcessEnv = process.env,
): Promise<NetworkCheckResult> {
  const activeProxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
  const hostnames = ['chatgpt.com', 'daily-cloudcode-pa.googleapis.com'];
  const targets = await Promise.all(
    hostnames.map((host) =>
      activeProxy ? probeHttpsViaProxy(host, activeProxy) : probeHttpsDirect(host),
    ),
  );
  return {
    ok: targets.every((t) => t.ok),
    proxySummary: describeProxyEnv(env),
    checkedAt: new Date().toISOString(),
    targets,
  };
}

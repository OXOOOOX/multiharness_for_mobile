import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ApprovalDecision,
  ApprovalRisk,
  DetectedHarness,
  HarnessKind,
  SessionEventPayload,
} from '@multiharness/protocol';

const execFileAsync = promisify(execFile);

export interface AdapterTurnContext {
  sessionId: string;
  hostId: string;
  cwd: string;
  prompt: string;
  model?: string;
  thinking?: string;
  remoteAgentId?: string;
  externalSessionId?: string;
  useWorktree?: boolean;
  requireApprovalBeforeApply?: boolean;
  /** Planner and delegated, text-only tasks use their own empty working directory. */
  readOnly?: boolean;
  signal: AbortSignal;
  emit: (event: SessionEventPayload) => void;
  setExternalSessionId: (externalId: string) => void;
  requestApproval: (req: {
    signal?: AbortSignal;
    title: string;
    description: string;
    commandOrAction: string;
    risk: ApprovalRisk;
    diffPreview?: string;
  }) => Promise<{ decision: ApprovalDecision; note?: string }>;
}

export interface AdapterTurnResult {
  finalText: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface HarnessAdapter {
  readonly kind: HarnessKind;
  readonly displayName: string;
  detect(): Promise<DetectedHarness>;
  runTurn(ctx: AdapterTurnContext): Promise<AdapterTurnResult>;
  parseOutputLine(line: string): SessionEventPayload[];
}

export async function resolveExecutable(
  candidates: string[],
  envVarName?: string,
): Promise<string | null> {
  const custom = envVarName && process.env[envVarName]?.trim();
  if (custom) {
    if (/\.ps1$/i.test(custom)) return null;
    candidates = [custom];
  }

  const isWin = process.platform === 'win32';
  for (const candidate of candidates) {
    try {
      if (path.isAbsolute(candidate)) {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
        continue;
      }
      const locator = isWin ? 'where.exe' : 'which';
      const { stdout } = await execFileAsync(locator, [candidate], {
        timeout: 4000,
        windowsHide: true,
      });
      const lines = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (lines.length === 0) continue;

      if (isWin) {
        const preferred =
          lines.find((p) => /\.(exe|cmd|bat)$/i.test(p)) ||
          lines.find((p) => !/\.ps1$/i.test(p));
        if (preferred) return preferred;
      } else {
        return lines[0];
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function cliCommand(binPath: string, args: string[]) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(binPath)) {
    return { file: binPath, args, windowsVerbatimArguments: false };
  }
  // cmd /s strips one outer quote pair. Each token needs its own inner quotes
  // for paths with spaces; reject expansion and embedded quote characters.
  const tokens = [binPath, ...args];
  if (tokens.some(value => /["%\r\n\0]/.test(value))) {
    throw new Error('Windows 命令参数包含不支持的字符。');
  }
  const command = tokens.map(value => `"${value}"`).join(' ');
  return { file: 'cmd.exe', args: ['/d', '/s', '/v:off', '/c', `"${command}"`], windowsVerbatimArguments: true };
}

export async function readCliVersion(binPath: string, args: string[] = ['--version']): Promise<string | undefined> {
  try {
    const command = cliCommand(binPath, args);
    const { stdout } = await execFileAsync(command.file, command.args, {
      timeout: 5000, windowsHide: true, windowsVerbatimArguments: command.windowsVerbatimArguments,
    });
    const firstLine = stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return firstLine;
  } catch {
    return undefined;
  }
}

export function spawnCliProcess(
  binPath: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  detached = false,
): ChildProcess {
  const command = cliCommand(binPath, args);
  return spawn(command.file, command.args, {
    cwd,
    detached,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: command.windowsVerbatimArguments,
    env,
  });
}

export async function runStreamingJsonCli(options: {
  binPath: string;
  args: string[];
  stdinText: string;
  cwd: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  onLine: (line: string) => void;
  onStderr?: (text: string) => void;
}): Promise<{ exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    options.signal.throwIfAborted();
    const child = spawnCliProcess(options.binPath, options.args, options.cwd, options.env);
    let stdoutBuffer = '';
    let settled = false;

    const cleanupAbort = () => {
      options.signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
      if (process.platform === 'win32') {
        // Stopping only the .cmd wrapper leaves the worker and its pipes alive.
        execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, err => {
          if (err) child.kill();
        });
        return;
      }
      child.kill('SIGTERM');
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 3000).unref();
    };

    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let nlIndex = stdoutBuffer.indexOf('\n');
      while (nlIndex !== -1) {
        const line = stdoutBuffer.slice(0, nlIndex).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(nlIndex + 1);
        if (line.trim()) {
          options.onLine(line);
        }
        nlIndex = stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (text.trim() && options.onStderr) {
        options.onStderr(text);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    });

    child.on('close', (code) => {
      if (stdoutBuffer.trim()) {
        options.onLine(stdoutBuffer.trim());
      }
      if (settled) return;
      settled = true;
      cleanupAbort();
      resolve({ exitCode: code });
    });

    if (child.stdin) {
      child.stdin.on('error', (err: NodeJS.ErrnoException) => {
        // A CLI may reject its arguments and exit before reading the prompt.
        if (err.code !== 'EPIPE' && !settled) {
          settled = true;
          cleanupAbort();
          onAbort();
          reject(err);
        }
      });
      child.stdin.end(options.stdinText);
    }
  });
}

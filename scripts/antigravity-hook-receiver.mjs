#!/usr/bin/env node
/**
 * Standalone Antigravity Hook Receiver (Node 24+, zero external dependencies).
 * Reads Hook JSON from stdin, strictly whitelists metadata fields (dropping
 * lastUserInput, prompts, and secrets), and forwards to the local Hub.
 */
import process from 'node:process';

const MAX_STDIN_BYTES = 256 * 1024;
const ALLOWED_SURFACES = new Set([
  'antigravity_desktop',
  'antigravity_ide',
  'antigravity_cli',
  'gemini_cli',
]);

function parseArgs(argv) {
  let dryRun = false;
  let hubUrl = process.env.MULTIHARNESS_HUB_URL || 'http://127.0.0.1:4310';
  let token = process.env.MULTIHARNESS_HOOK_TOKEN || '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--hub-url' && argv[i + 1]) {
      hubUrl = argv[++i];
    } else if (arg.startsWith('--hub-url=')) {
      hubUrl = arg.slice('--hub-url='.length);
    } else if (arg === '--token' && argv[i + 1]) {
      token = argv[++i];
    } else if (arg.startsWith('--token=')) {
      token = arg.slice('--token='.length);
    }
  }
  return { dryRun, hubUrl, token };
}

function asString(value, maxLen) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function sanitizeHookPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Hook payload must be a JSON object.');
  }

  const conversationId = asString(raw.conversationId ?? raw.conversation_id, 200);
  const workspaceCwd = asString(raw.workspaceCwd ?? raw.workspace_cwd ?? raw.cwd, 4096);
  const eventType = asString(raw.eventType ?? raw.event_type ?? raw.event, 100);
  const surface = asString(raw.surface, 64) || 'antigravity_desktop';
  const timestamp = asString(raw.timestamp, 80) || new Date().toISOString();
  const title = asString(raw.title, 240);
  const transcriptPath = asString(raw.transcriptPath ?? raw.transcript_path, 4096);

  if (!conversationId) throw new Error('Missing conversationId in hook payload.');
  if (!workspaceCwd) throw new Error('Missing workspaceCwd in hook payload.');
  if (!eventType) throw new Error('Missing eventType in hook payload.');
  if (!ALLOWED_SURFACES.has(surface)) throw new Error(`Unsupported surface: ${surface}`);

  // Strictly whitelist ONLY safe metadata; never forward lastUserInput, prompts, env, or secrets.
  const sanitized = {
    conversationId,
    workspaceCwd,
    eventType,
    surface,
    timestamp,
  };
  if (title !== undefined) sanitized.title = title;
  if (transcriptPath !== undefined) sanitized.transcriptPath = transcriptPath;
  return sanitized;
}

function assertLoopbackUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Hub URL must use http or https.');
  }
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('Hook receiver only forwards to loopback Hub addresses.');
  }
  return parsed;
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      throw new Error('Hook stdin payload exceeds 256 KiB limit.');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main() {
  const { dryRun, hubUrl, token } = parseArgs(process.argv.slice(2));
  const rawText = await readStdin();
  if (!rawText) {
    throw new Error('Empty stdin received.');
  }
  const parsed = JSON.parse(rawText);
  const sanitized = sanitizeHookPayload(parsed);

  if (dryRun) {
    process.stdout.write(JSON.stringify(sanitized) + '\n');
    return;
  }

  const base = assertLoopbackUrl(hubUrl);
  const endpoint = new URL('/api/antigravity/hooks', base);
  const headers = { 'content-type': 'application/json' };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(sanitized),
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`Hub rejected hook (${response.status}): ${bodyText.slice(0, 200)}`);
  }
}

main().catch((err) => {
  process.stderr.write(`[antigravity-hook-receiver] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});

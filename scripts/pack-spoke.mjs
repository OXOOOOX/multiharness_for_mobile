// Package built server code for a second host without copying any machine state.
import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const daemon = join(root, 'packages/daemon');
const archive = join(root, 'dist/multiharness-spoke.tar.gz');
const stage = mkdtempSync(join(tmpdir(), 'multiharness-spoke-'));

function copy(file, target) {
  const dest = join(stage, target);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(file));
}

function workspace(folder, target) {
  copy(join(folder, 'package.json'), join(target, 'package.json'));
  // Select only compiled counterparts of current sources, not stale files in dist.
  for (const src of globSync('**/*.ts', { cwd: join(folder, 'src') })) {
    if (src.endsWith('.d.ts')) continue;
    const file = join('dist', src.replace(/\.ts$/, '.js'));
    copy(join(folder, file), join(target, file));
  }
}

const visited = new Set();
function dependency(name, parent, bundled = false) {
  const manifest = findPackageJSON(name, parent);
  if (!manifest) throw new Error(`Missing ${name}. Run npm ci and npm run build first.`);
  if (visited.has(manifest)) return;
  visited.add(manifest);
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  const src = dirname(manifest);
  const dest = bundled ? join('licenses', name, pkg.version) : join('node_modules', name);
  for (const file of readdirSync(src)) {
    if (/^(license|copying|notice|thirdpartynotices)(\.(md|txt))?$/i.test(file)) {
      copy(join(src, file), join(dest, file));
    }
  }
  if (!bundled) {
    copy(manifest, join(dest, 'package.json'));
    const files = name === 'ws'
      ? ['index.js', 'wrapper.mjs', ...globSync('lib/*.js', { cwd: src })]
      : name === 'yaml' ? globSync('dist/**/*.js', { cwd: src }) : ['dist/index.js'];
    for (const file of files) copy(join(src, file), join(dest, file));
  }
  // codex-acp bundles its JS dependencies. NativeAgent sets CODEX_PATH to
  // the executing machine's installed CLI, so no platform binary is shipped.
  for (const child of Object.keys(pkg.dependencies ?? {})) {
    if (child !== '@openai/codex') dependency(child, manifest, true);
  }
}

try {
  workspace(daemon, '.');
  workspace(join(root, 'packages/protocol'), 'node_modules/@multiharness/protocol');
  dependency('ws', join(daemon, 'package.json'));
  dependency('yaml', join(daemon, 'package.json'));
  dependency('@agentclientprotocol/codex-acp', join(daemon, 'package.json'));
  execFileSync('tar', ['-czf', 'spoke.tar.gz', 'package.json', 'dist', 'node_modules', 'licenses'], {
    cwd: stage, env: { ...process.env, COPYFILE_DISABLE: '1' }, windowsHide: true,
  });
  mkdirSync(dirname(archive), { recursive: true });
  writeFileSync(archive, readFileSync(join(stage, 'spoke.tar.gz')));
  console.log(archive);
} finally {
  rmSync(stage, { recursive: true, force: true });
}

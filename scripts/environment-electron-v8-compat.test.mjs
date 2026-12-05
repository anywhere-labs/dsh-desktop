/**
 * Exercise Electron (V8 wire format v16) talking to a standalone Node 24/26 daemon (max v15)
 * through `@deepseek-ai/dsh-environment` without modifying `lib/daemon.js`.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const REPO = resolve(import.meta.dirname, '..')

function resolveEnvironmentPackage(workspace) {
  const req = createRequire(resolve(REPO, workspace, 'package.json'))
  try {
    return { req, manifestPath: req.resolve('@deepseek-ai/dsh-environment/package.json') }
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND' && String(error.message).includes("'@deepseek-ai/dsh-environment/package.json'")) {
      return undefined
    }
    throw error
  }
}

function resolveElectronBinary(req) {
  try {
    const binary = req('electron')
    return typeof binary === 'string' && existsSync(binary) ? binary : undefined
  } catch {
    return undefined
  }
}

const PROBE = `
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import v8 from 'node:v8';

const workspaceManifest = process.env.DSH_ENV_WORKSPACE_MANIFEST;
const daemonNode = process.env.DSH_ENV_DAEMON_NODE;
const req = createRequire(workspaceManifest);
const { Context } = await import(pathToFileURL(req.resolve('@deepseek-ai/cordis')).href);
const { z } = await import(pathToFileURL(req.resolve('zod')).href);
const envMod = await import(pathToFileURL(req.resolve('@deepseek-ai/dsh-environment')).href);
const daemonPath = req.resolve('@deepseek-ai/dsh-environment/daemon.js');

// Confirm this Electron binary really writes V8 format version 16 natively (otherwise the test would not catch regressions).
const rawHeader = v8.serialize({ probe: true });
assert.equal(rawHeader[0], 255, 'expected V8 kVersion tag');
assert.ok(rawHeader[1] >= 15, 'expected V8 wire format >= 15');

const ctx = new Context();
await ctx.plugin(envMod.EnvironmentRegistry, {
  // Force multi-part frame splitting so both single frames and part-frame payloads are tested end to end.
  maxFrameBytes: 1024,
  maxMessageBytes: 1024 * 1024,
  maxPending: 4,
  cancelGraceMs: 10_000,
  killGraceMs: 2000,
  connectTimeoutMs: 10_000,
});

const handle = ctx.environments.handle('test-node-daemon');
let child;
ctx.environments.register({ handle, displayName: 'Standalone Node Daemon' }, {
  async open() {
    child = spawn(daemonNode, [daemonPath, 'serve', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    const ended = new Promise((resolveEnd) => {
      child.once('exit', (code, signal) => resolveEnd(new Error(\`daemon exited (\${signal ?? code}): \${stderr.trim()}\`)));
    });
    return {
      input: child.stdout,
      output: child.stdin,
      security: { kind: 'authenticated-transport' },
      ended,
      close: () => { child.kill(); },
    };
  },
});

const signal = AbortSignal.timeout(15_000);
try {
  // 1. Handshake + capabilities (small request/result frames)
  const caps = await ctx.environments.capabilities(handle, { signal });
  assert.equal(caps.platform, process.platform);

  // 2. Multi-part split frame (> 1024 bytes) with binary Uint8Array, env.fs.readdir, and host origin callback
  const seen = [];
  const run = ctx.environments.define(async ({ payload, label }, env) => {
    const entries = await env.fs.readdir(env.cwd);
    const ack = await env.origin.report({ label, length: payload.length });
    return {
      ack,
      cwdEntries: entries.length,
      length: payload.length,
      first: payload[0],
      last: payload[payload.length - 1],
      echo: payload.subarray(0, 8),
    };
  }, {
    result: z.object({
      ack: z.string(),
      cwdEntries: z.number(),
      length: z.number(),
      first: z.number(),
      last: z.number(),
      echo: z.instanceof(Uint8Array),
    }),
    handlers: {
      report: ({ label, length }) => {
        seen.push({ label, length });
        return \`ok:\${label}:\${length}\`;
      },
    },
  });

  const payload = new Uint8Array(4096);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  const result = await run(handle, { payload, label: 'electron-to-node' }, { signal });
  assert.equal(result.ack, 'ok:electron-to-node:4096');
  assert.ok(result.cwdEntries >= 0);
  assert.equal(result.length, 4096);
  assert.equal(result.first, 0);
  assert.equal(result.last, 255);
  assert.deepEqual([...result.echo], [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(seen, [{ label: 'electron-to-node', length: 4096 }]);
} finally {
  await ctx.fiber.dispose();
  child?.kill();
}
`

// Stable is frozen on 0.2.1-rc.3 which has no @deepseek-ai/dsh-environment; test Beta and Next.
for (const workspace of ['dsh-plugin-desktop-beta', 'dsh-desktop-next']) {
  const resolved = resolveEnvironmentPackage(workspace)
  test(`${workspace}: Electron Host interoperates with standalone Node daemon without modifying daemon.js`, {
    skip: resolved === undefined && 'runtime dependencies are not installed; run corepack yarn install',
  }, () => {
    const pkgDir = dirname(resolved.manifestPath)
    const manifest = JSON.parse(readFileSync(resolved.manifestPath, 'utf8'))
    const tarball = resolve(REPO, 'vendor', 'dsh-runtime', manifest.version, `deepseek-ai-dsh-environment-${manifest.version}.tgz`)

    // 1. daemon.js must remain byte-for-byte identical to the upstream tarball so remote caches stay shared with dsh CLI.
    const installedDaemon = readFileSync(join(pkgDir, 'lib', 'daemon.js'))
    const vendoredDaemon = execFileSync('tar', ['-xOf', tarball, 'package/lib/daemon.js'])
    assert.equal(
      createHash('sha256').update(installedDaemon).digest('hex'),
      createHash('sha256').update(vendoredDaemon).digest('hex'),
      'patches/dsh-environment@<version>.patch must not modify lib/daemon.js',
    )

    // 2. When Electron is installed, exercise a real Electron (V8 v16) Host against standalone Node (V8 v15) daemon.js.
    const electron = resolveElectronBinary(resolved.req)
    if (electron === undefined) return

    const result = spawnSync(electron, ['--input-type=module', '-e', PROBE], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DSH_ENV_WORKSPACE_MANIFEST: pathToFileURL(resolve(REPO, workspace, 'package.json')).href,
        DSH_ENV_DAEMON_NODE: process.execPath,
      },
    })
    assert.equal(
      result.status,
      0,
      `Electron Host failed to talk to standalone Node daemon in ${workspace}; carry patches/dsh-environment@${manifest.version}.patch until upstream handles V8 format v16.\n${result.stderr || result.stdout}`,
    )
  })
}

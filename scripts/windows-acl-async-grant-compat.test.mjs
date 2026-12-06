/** Exercise O(1) fast path, async workspace grant, background label backfill, and runner CLIs in Beta and Next. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

const SANDBOX_LOCAL = '@deepseek-ai/dsh-sandbox-local'
const ACL_RUNNER = '@deepseek-ai/dsh-sandbox-windows-acl/runner'
const ACL_PACKAGE = '@deepseek-ai/dsh-sandbox-windows-acl'
const CORDIS = '@deepseek-ai/cordis'

function resolveInWorkspace(workspace, specifier) {
  try {
    return createRequire(resolve(workspace, 'package.json')).resolve(specifier)
  } catch (error) {
    // check:layout also runs in CI jobs that do not install runtime dependencies.
    if (error?.code === 'MODULE_NOT_FOUND') return undefined
    throw error
  }
}

function runRunner(runnerEntry, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [runnerEntry, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', rejectPromise)
    child.once('close', (code, signal) => resolvePromise({ code, signal, stdout, stderr }))
  })
}

function writeFakeRunner(directory, scriptBody) {
  const path = join(directory, 'fake-runner.mjs')
  writeFileSync(path, scriptBody, 'utf8')
  return path
}

function seedTempCapability(provider, sessionId, workspaceRoot, tempDir) {
  mkdirSync(tempDir, { recursive: true })
  const key = JSON.stringify([String(sessionId), workspaceRoot])
  provider.tempCapabilities.set(key, {
    dir: tempDir,
    writeSid: 'S-1-4-99-99',
    grant: { dispose() {} },
  })
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolveDelay => setTimeout(resolveDelay, 20))
  }
  return predicate()
}

for (const workspace of ['dsh-plugin-desktop-beta', 'dsh-desktop-next']) {
  const sandboxEntry = resolveInWorkspace(workspace, SANDBOX_LOCAL)
  const runnerEntry = resolveInWorkspace(workspace, ACL_RUNNER)
  const aclEntry = resolveInWorkspace(workspace, ACL_PACKAGE)
  const cordisEntry = resolveInWorkspace(workspace, CORDIS)
  const missing = sandboxEntry === undefined || runnerEntry === undefined || aclEntry === undefined || cordisEntry === undefined

  test(`${workspace}: LocalSandboxProvider handles O(1) fast path, async grant, deduplication, abort/failure, and dispose cleanup`, {
    skip: missing && 'runtime dependencies are not installed; run corepack yarn install',
  }, async () => {
    const { Context } = await import(pathToFileURL(cordisEntry).href)
    const { LocalSandboxProvider } = await import(pathToFileURL(sandboxEntry).href)
    const { canonicalPath } = await import(pathToFileURL(resolveInWorkspace(workspace, '@deepseek-ai/dsh-sandbox')).href)

    const base = mkdtempSync(join(tmpdir(), 'dsh-acl-async-'))
    try {
      const rawWs = join(base, 'workspace')
      const countFile = join(base, 'count.txt')
      const labelLogFile = join(base, 'label-log.txt')
      mkdirSync(rawWs, { recursive: true })
      const ws = canonicalPath(rawWs)
      writeFileSync(countFile, '0', 'utf8')
      writeFileSync(labelLogFile, '', 'utf8')

      const fakeSuccessRunner = writeFakeRunner(base, `
        import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
        const mode = process.argv[2]
        if (mode === '--grant-workspace') {
          const count = Number(readFileSync(${JSON.stringify(countFile)}, 'utf8')) + 1
          writeFileSync(${JSON.stringify(countFile)}, String(count), 'utf8')
          setTimeout(() => process.exit(0), 220)
        } else if (mode === '--label-workspace') {
          appendFileSync(${JSON.stringify(labelLogFile)}, process.argv[3] + '\\n', 'utf8')
          setTimeout(() => process.exit(0), 150)
        } else {
          process.exit(2)
        }
      `)

      // 1. Slow path: off-thread grant deduplication, event-loop responsiveness, and single background backfill.
      const ctx1 = new Context()
      const fiber1 = await ctx1.plugin(LocalSandboxProvider, {})
      try {
        const provider = ctx1.sandbox
        provider.internals = {
          platform: 'win32',
          windowsAclRunnerEntry: fakeSuccessRunner,
          windowsAclHasExactGrant: () => false,
        }
        seedTempCapability(provider, 'sess-1', ws, join(base, 'private-temp-1'))
        seedTempCapability(provider, 'sess-2', ws, join(base, 'private-temp-1b'))

        let timerTicks = 0
        const ticker = setInterval(() => { timerTicks += 1 }, 20)
        const [res1, res2] = await Promise.all([
          provider.confine(['git', 'status'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-1' }),
          provider.confine(['git', 'diff'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-2' }),
        ]).finally(() => clearInterval(ticker))

        assert.ok(timerTicks >= 3, `expected event loop timer ticks during async grant, got ${timerTicks}`)
        assert.equal(readFileSync(countFile, 'utf8'), '1', 'concurrent confines must deduplicate workspace grant spawn')
        assert.equal(res1.argv[1], fakeSuccessRunner)
        assert.equal(res2.argv[1], fakeSuccessRunner)

        // Subsequent call hits the workspaceGrants cache without spawning again.
        await provider.confine(['git', 'log'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-1' })
        assert.equal(readFileSync(countFile, 'utf8'), '1', 'cached workspace grant must not respawn')

        await waitFor(() => readFileSync(labelLogFile, 'utf8').trim().split('\n').filter(Boolean).length === 1)
        assert.deepEqual(readFileSync(labelLogFile, 'utf8').trim().split('\n').filter(Boolean), [ws])
      } finally {
        await fiber1.dispose()
      }

      // 2. O(1) fast path: hasExactGrant === true returns immediately without --grant-workspace and triggers --label-workspace once.
      writeFileSync(countFile, '0', 'utf8')
      writeFileSync(labelLogFile, '', 'utf8')
      const ctxFast = new Context()
      const fiberFast = await ctxFast.plugin(LocalSandboxProvider, {})
      try {
        const provider = ctxFast.sandbox
        provider.internals = {
          platform: 'win32',
          windowsAclRunnerEntry: fakeSuccessRunner,
          windowsAclHasExactGrant: () => true,
        }
        seedTempCapability(provider, 'sess-fast', ws, join(base, 'private-temp-fast'))

        const fastStart = Date.now()
        await provider.confine(['git', 'status'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-fast' })
        await provider.confine(['git', 'diff'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-fast' })
        const fastElapsed = Date.now() - fastStart
        assert.ok(fastElapsed < 150, `O(1) fast path should not wait on background label subprocess (${fastElapsed} ms)`)
        assert.equal(readFileSync(countFile, 'utf8'), '0', 'O(1) fast path must not spawn --grant-workspace')
        await waitFor(() => readFileSync(labelLogFile, 'utf8').trim().split('\n').filter(Boolean).length === 1)
        assert.deepEqual(readFileSync(labelLogFile, 'utf8').trim().split('\n').filter(Boolean), [ws])
      } finally {
        await fiberFast.dispose()
      }

      // 3. Aborting one caller rejects immediately while letting the shared grant settle and cache.
      writeFileSync(countFile, '0', 'utf8')
      const ctx2 = new Context()
      const fiber2 = await ctx2.plugin(LocalSandboxProvider, {})
      try {
        const provider = ctx2.sandbox
        provider.internals = {
          platform: 'win32',
          windowsAclRunnerEntry: fakeSuccessRunner,
          windowsAclHasExactGrant: () => false,
        }
        seedTempCapability(provider, 'sess-abort', ws, join(base, 'private-temp-2'))
        seedTempCapability(provider, 'sess-after', ws, join(base, 'private-temp-2b'))

        const ac = new AbortController()
        const abortReason = new Error('caller cancelled')
        const pending = provider.confine(
          ['git', 'status'],
          { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-abort' },
          ac.signal,
        )
        setTimeout(() => ac.abort(abortReason), 40)
        await assert.rejects(pending, error => error === abortReason)

        await new Promise(resolveDelay => setTimeout(resolveDelay, 250))
        await provider.confine(['git', 'status'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-after' })
        assert.equal(readFileSync(countFile, 'utf8'), '1', 'background grant should complete and cache for next caller')
      } finally {
        await fiber2.dispose()
      }

      // 4. Failing helper rejects with SandboxPreparationError and does not cache the failure.
      const failDir = join(base, 'fail-runner')
      mkdirSync(failDir, { recursive: true })
      const failCountFile = join(base, 'fail-count.txt')
      writeFileSync(failCountFile, '0', 'utf8')
      const fakeFailRunner = writeFakeRunner(failDir, `
        import { readFileSync, writeFileSync } from 'node:fs'
        const count = Number(readFileSync(${JSON.stringify(failCountFile)}, 'utf8')) + 1
        writeFileSync(${JSON.stringify(failCountFile)}, String(count), 'utf8')
        process.stderr.write('windows-acl-run: simulated win32 5\\n')
        process.exit(127)
      `)
      const ctx3 = new Context()
      const fiber3 = await ctx3.plugin(LocalSandboxProvider, {})
      try {
        const provider = ctx3.sandbox
        provider.internals = {
          platform: 'win32',
          windowsAclRunnerEntry: fakeFailRunner,
          windowsAclHasExactGrant: () => false,
        }
        seedTempCapability(provider, 'sess-fail', ws, join(base, 'private-temp-3'))

        await assert.rejects(
          provider.confine(['git', 'status'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-fail' }),
          error => error?.code === 'SANDBOX_PREPARATION_FAILED' && String(error.message).includes('simulated win32 5'),
        )
        await assert.rejects(
          provider.confine(['git', 'status'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-fail' }),
          error => error?.code === 'SANDBOX_PREPARATION_FAILED',
        )
        assert.equal(readFileSync(failCountFile, 'utf8'), '2', 'failed grant must not be cached')
      } finally {
        await fiber3.dispose()
      }

      // 5. Disposing the provider terminates an in-flight --grant-workspace subprocess promptly.
      const hangDir = join(base, 'hang-runner')
      mkdirSync(hangDir, { recursive: true })
      const hangRunner = writeFakeRunner(hangDir, `
        setTimeout(() => process.exit(0), 30_000)
      `)
      const ctx4 = new Context()
      const fiber4 = await ctx4.plugin(LocalSandboxProvider, {})
      const provider4 = ctx4.sandbox
      provider4.internals = {
        platform: 'win32',
        windowsAclRunnerEntry: hangRunner,
        windowsAclHasExactGrant: () => false,
      }
      seedTempCapability(provider4, 'sess-hang', ws, join(base, 'private-temp-4'))
      const hangPromise = provider4.confine(
        ['git', 'status'],
        { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-hang' },
      )
      await new Promise(resolveDelay => setTimeout(resolveDelay, 60))
      const disposeStart = Date.now()
      await fiber4.dispose()
      const disposeElapsed = Date.now() - disposeStart
      assert.ok(disposeElapsed < 2_000, `dispose took too long (${disposeElapsed} ms)`)
      await assert.rejects(hangPromise, /SANDBOX_PREPARATION_FAILED|killed|SIGTERM|exited/)

      // 6. Disposing the provider terminates an active background --label-workspace subprocess.
      const labelHangDir = join(base, 'label-hang-runner')
      mkdirSync(labelHangDir, { recursive: true })
      const pidFile = join(base, 'label-pid.txt')
      const labelHangRunner = writeFakeRunner(labelHangDir, `
        import { writeFileSync } from 'node:fs'
        writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8')
        setTimeout(() => process.exit(0), 30_000)
      `)
      const ctx5 = new Context()
      const fiber5 = await ctx5.plugin(LocalSandboxProvider, {})
      const provider5 = ctx5.sandbox
      provider5.internals = {
        platform: 'win32',
        windowsAclRunnerEntry: labelHangRunner,
        windowsAclHasExactGrant: () => true,
      }
      seedTempCapability(provider5, 'sess-label-hang', ws, join(base, 'private-temp-5'))
      await provider5.confine(['git', 'status'], { mode: 'workspace-write', workspaceRoot: ws, sessionId: 'sess-label-hang' })
      const started = await waitFor(() => {
        try { return readFileSync(pidFile, 'utf8').trim().length > 0 } catch { return false }
      })
      assert.equal(started, true, 'background --label-workspace helper should start')
      const childPid = Number(readFileSync(pidFile, 'utf8').trim())
      assert.equal(isPidAlive(childPid), true)
      await fiber5.dispose()
      const exited = await waitFor(() => !isPidAlive(childPid))
      assert.equal(exited, true, 'dispose() must terminate active --label-workspace child process')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  test(`${workspace}: windows-acl runner --grant-workspace and --label-workspace validate arguments`, {
    skip: missing && 'runtime dependencies are not installed; run corepack yarn install',
  }, async () => {
    const { workspaceWriteSid } = await import(pathToFileURL(aclEntry).href)
    const base = mkdtempSync(join(tmpdir(), 'dsh-acl-cli-'))
    try {
      const missingDir = join(base, 'does-not-exist')
      const resMissing = await runRunner(runnerEntry, [
        '--grant-workspace', missingDir,
        '--write-sid', workspaceWriteSid(missingDir),
      ])
      assert.equal(resMissing.code, 127)
      assert.match(resMissing.stderr, /^windows-acl-run: --grant-workspace is not an existing directory:/m)

      const mismatch = await runRunner(runnerEntry, [
        '--grant-workspace', base,
        '--write-sid', 'S-1-4-0-0',
      ])
      assert.equal(mismatch.code, 127)
      assert.match(mismatch.stderr, /^windows-acl-run: --write-sid does not match --grant-workspace$/m)

      const missingSid = await runRunner(runnerEntry, ['--grant-workspace', base])
      assert.equal(missingSid.code, 127)
      assert.match(missingSid.stderr, /^windows-acl-run: missing --write-sid$/m)

      const labelMissing = await runRunner(runnerEntry, ['--label-workspace', missingDir])
      assert.equal(labelMissing.code, 127)
      assert.match(labelMissing.stderr, /^windows-acl-run: --label-workspace is not an existing directory:/m)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
}

/**
 * A real Next Host notices another process rewriting its data directory's workspace registry (#1636), and its check
 * never gets in the way of anyone's registry writes.
 *
 * The registry is seeded with one workspace and the Host loads it. A second writer then publishes the file the way
 * dsh-storage-json does (temp file, then rename over the target), as a `dsh web` started earlier republishing its older
 * registry would. That must reach the Desktop as a `data-conflict` notification and the standard log; a burst of
 * further publishes must all succeed: on Windows a rename over a file any process holds open fails with EPERM, so a
 * check that read the file could fail the very writes it watches.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { DesktopHostProcess } from '../lib/host-process.js'
import { NextProfiles } from '../lib/profiles.js'
import { authenticateWebHost } from '../lib/web-document.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const home = mkdtempSync(join(tmpdir(), 'dsh-workspace-conflict-'))
const profiles = new NextProfiles(home)
profiles.ensure('desktop')
profiles.setFeatures('desktop', { market: false, remoteControl: false })
writeFileSync(join(profiles.directory('desktop'), 'cordis.patch.yml'), JSON.stringify([
  { id: 'ui-settings-account', config: { step: 'done', completion: 'skipped' } },
]), { mode: 0o600 })

const storages = join(home, 'storages')
const file = join(storages, 'workspace.json')
const directory = (name) => { const path = join(home, 'projects', name); mkdirSync(path, { recursive: true }); return realpathSync.native(path) }
const now = new Date().toISOString()
const row = (path, title) => ({ path, title, sessionIds: [], createdAt: now, updatedAt: now })
const held = randomUUID(), foreign = randomUUID()
const heldPath = directory('held'), foreignPath = directory('foreign')
/** The registry document dsh-storage-json writes for the `workspace` unit. */
const registry = (workspaces) => `${JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: Object.keys(workspaces), archivedSessionIds: [], pinnedSessionIds: [] },
  tables: { workspaces },
}, null, 2)}\n`
/**
 * Publish as the official JSON backend does: write a same-directory temp file, then rename it over the target.
 * Windows real-time protection briefly opens new files to scan them, which fails a rename with EPERM whoever else is
 * running; the writer here retries so that noise does not decide the result, and counts it for the comparison below.
 */
const publishTo = (directory, target, text) => {
  const temp = join(directory, `.${randomUUID()}.tmp`)
  writeFileSync(temp, text, { mode: 0o600 })
  for (let attempt = 0; ; attempt++) {
    try { renameSync(temp, target); return attempt } catch (error) {
      if (error.code !== 'EPERM' || attempt === 20) throw error
      const until = Date.now() + 20
      while (Date.now() < until) { /* brief synchronous back-off, as a scan clears in milliseconds */ }
    }
  }
}
const publish = (text) => publishTo(storages, file, text)
mkdirSync(storages, { recursive: true, mode: 0o700 })
publish(registry({ [held]: row(heldPath, 'held') }))

const notifications = []
const output = []
const host = new DesktopHostProcess(process.execPath, root, profiles.directory('desktop'), undefined,
  { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }, undefined, undefined, undefined, join(root, 'lib/host.js'),
  undefined, notification => { notifications.push(notification) }, chunk => { output.push(chunk) })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const waitFor = async (condition, what, ms = 30_000) => {
  const deadline = Date.now() + ms
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await sleep(100)
  }
}
try {
  const ready = await host.start()
  const origin = new URL(ready.url).origin
  const cookie = await authenticateWebHost(ready.url)
  /** Call the Host's own Web API, as the official client does. */
  const rpc = async (namespace, method, args) => {
    const response = await fetch(`${origin}/api/${namespace}/${method}`, {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: `${namespace}/${method}`, payload: { args } }),
    })
    const reply = await response.json()
    assert.equal(reply.result?.ok, true, JSON.stringify(reply))
    return reply.result.value
  }
  // The Host's own registry writes, one after another as a person working would make them, are never reported.
  const created = []
  for (const name of ['own-a', 'own-b', 'own-c']) {
    const { workspace } = await rpc('workspace', 'create', { request: { path: directory(name) } })
    created.push(workspace.id)
  }
  const { sessionId } = await rpc('session', 'create', { request: { cwd: heldPath } })
  await rpc('workspace', 'pinSession', { request: { sessionId } })
  const own = readFileSync(file, 'utf8')
  for (const id of created) assert.match(own, new RegExp(id), 'the Host must have written its new workspaces to the file')
  assert.match(own, new RegExp(sessionId), 'the Host must have written its pin to the file')
  await sleep(5000)
  assert.deepEqual(notifications, [], 'the Host\'s own writes must not read as another process\'s')

  // Another process republishes an older registry without the workspace this Host holds.
  publish(registry({ [foreign]: row(foreignPath, 'foreign') }))
  await waitFor(() => notifications.length === 1, 'the external-write notification')
  assert.deepEqual(notifications[0], { outcome: 'data-conflict' })

  // A burst of publishes while the check runs, beside the same burst into a directory nothing watches. Retried renames
  // come from the operating system in both; the check reads attributes only and must not add a pattern of its own.
  const burst = (directory, target) => {
    let retried = 0
    for (let index = 0; index < 200; index++) retried += publishTo(directory, target, registry({ [foreign]: row(foreignPath, `foreign ${String(index)}`) }))
    return retried
  }
  const control = join(home, 'control'); mkdirSync(control)
  const retriedWatched = burst(storages, file)
  const retriedControl = burst(control, join(control, 'workspace.json'))
  // The burst settles into one more standing foreign version, reported once more.
  await waitFor(() => notifications.length === 2, 'the notification for the burst')
  await sleep(4000)
  assert.equal(notifications.length, 2)

  const log = output.join('')
  assert.match(log, /registry\.external-write/u)
  assert.match(log, /"heldWorkspaces":4/u)
  console.log(`Workspace conflict passed against a real Next Host: its own startup and its own writes (3 workspaces created, a Session pinned) unreported, an older registry another writer published reported over IPC and in the standard log, 200 further publishes all landed while the check ran and reported once (renames the operating system made wait: ${String(retriedWatched)} watched, ${String(retriedControl)} unwatched).`)
} finally {
  await host.stop()
  rmSync(home, { recursive: true, force: true })
}

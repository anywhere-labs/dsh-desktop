/** Explicit native protocol checks with hidden windows and disposable user data. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, protocol, session } from 'electron'
import { NextDesktopRuntime } from '../lib/desktop-runtime.js'
import { installWindowNavigationGuards } from '../lib/frame-navigation.js'
import { forwardWebRequest, serveWebDocument } from '../lib/web-document.js'

const SHELL_PARTITION = 'dsh-shell'

if (process.argv.includes('--plugin-frames') && (process.platform === 'win32' || (process.platform === 'linux' && process.env.DISPLAY))) {
  void verifyPluginFrames()
} else if (process.platform !== 'linux' || !process.env.DISPLAY) {
  console.error('Run this native protocol check on Linux under xvfb-run; use check:next for portable headless checks.')
  app.exit(1)
} else {
  // Electron emits ready after evaluating its ESM entry; do not await it at module scope.
  void verify()
}

/** Exercise real child-frame navigation and shell-partition isolation without starting a Host. */
async function verifyPluginFrames() {
  const home = process.argv[process.argv.indexOf('--plugin-frames-home') + 1]
  assert.ok(home && dirname(resolve(home)) === resolve(tmpdir()) && basename(home).startsWith('dsh-next-plugin-frames-'),
    'Run yarn verify:plugin-frames so its launcher owns a disposable userData directory')
  app.setPath('userData', home)
  app.setPath('sessionData', home)
  protocol.registerSchemesAsPrivileged([{ scheme: 'dsh-app', privileges: {
    standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
  } }])
  const token = 'plugin-frame-fixture-token'
  const cookie = 'session=plugin-frame-fixture'
  const forwarded = []
  const observed = []
  const shellObserved = []
  const redirected = []
  const pluginHits = []
  const preventedSubFrames = []
  const shellPreventedSubFrames = []
  const pluginServer = createServer((request, response) => {
    pluginHits.push(request.url)
    if (request.url?.startsWith('/__bili/')) {
      response.setHeader('content-type', 'text/html; charset=utf-8')
      response.setHeader('access-control-allow-origin', 'dsh-app://app')
      response.end(`<!doctype html><h1 id="loopback-proof">Loopback panel loaded</h1><script>
        Promise.resolve().then(async () => {
          let appFetchStatus = 'blocked'
          try {
            const r = await fetch('dsh-app://app/loopback-probe', { method: 'POST', body: 'probe' })
            appFetchStatus = String(r.status)
          } catch {
            appFetchStatus = 'blocked'
          }
          const workerCode = "self.onmessage = async () => { try { const r = await fetch('dsh-app://app/loopback-worker-probe', { method: 'POST', body: 'probe' }); postMessage(String(r.status)); } catch { postMessage('blocked'); } }"
          const worker = new Worker(URL.createObjectURL(new Blob([workerCode], { type: 'text/javascript' })))
          const workerFetchStatus = await new Promise((resolve) => {
            worker.onmessage = (event) => { worker.terminate(); resolve(String(event.data)) }
            worker.onerror = () => { worker.terminate(); resolve('blocked') }
            worker.postMessage('go')
          })
          window.parent.postMessage({
            kind: 'loopback-panel',
            path: location.pathname + location.search + location.hash,
            title: document.querySelector('#loopback-proof')?.textContent ?? '',
            hasBridge: Boolean(globalThis.desktopNext || globalThis.dshDesktop),
            appFetchStatus,
            workerFetchStatus,
          }, '*')
        })
      </script>`)
    } else if (request.url === '/__bili') {
      response.writeHead(302, { location: '/__bili/?from=redirect' })
      response.end()
    } else if (request.url === '/external-redirect') {
      response.writeHead(302, { location: 'https://foreign.example/blocked' })
      response.end()
    } else {
      response.writeHead(404)
      response.end()
    }
  })
  const server = createServer((request, response) => {
    if (request.url === '/redirect-target') {
      redirected.push(request.headers)
      response.setHeader('access-control-allow-origin', 'dsh-app://app')
      response.end('redirected')
      return
    }
    assert.equal(request.headers['x-dsh-desktop-renderer'], token)
    assert.equal(request.headers.cookie, cookie)
    assert.equal(request.headers.origin, host)
    forwarded.push(request.url)
    if (request.url === '/studio/') {
      response.setHeader('content-type', 'text/html')
      response.end('<!doctype html><link rel="stylesheet" href="/studio/style.css"><h1 id="frame-proof">Plugin frame loaded</h1><script src="/studio/frame.js"></script>')
    } else if (request.url === '/studio/frame.js') {
      response.setHeader('content-type', 'text/javascript')
      response.end('globalThis.frameProof = fetch("/studio/data").then(async response => ({ status: response.status, body: await response.text() }))')
    } else if (request.url === '/studio/style.css') {
      response.setHeader('content-type', 'text/css')
      response.end('#frame-proof { color: rgb(1, 2, 3) }')
    } else if (request.url === '/redirect') {
      response.writeHead(302, { location: `${host}/redirect-target` })
      response.end()
    } else {
      response.end('authenticated fixture')
    }
  })
  let window
  let shellWindow
  let host
  let pluginOrigin
  let code = 0
  let stage = 'Electron ready'
  const deadline = setTimeout(() => { console.error(`Plugin frame check timed out: ${stage}`); app.exit(1) }, 45_000)
  try {
    await app.whenReady()
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    await new Promise(resolve => pluginServer.listen(0, '127.0.0.1', resolve))
    host = `http://127.0.0.1:${server.address().port}`
    pluginOrigin = `http://127.0.0.1:${pluginServer.address().port}`
    const shellSession = session.fromPartition(SHELL_PARTITION)
    shellSession.protocol.handle('dsh-app', async request => {
      const url = new URL(request.url)
      if (url.hostname !== 'shell') {
        shellObserved.push({ host: url.hostname, path: url.pathname, status: 403 })
        return new Response(null, { status: 403 })
      }
      if (url.pathname === '/foreign/') {
        return new Response('<!doctype html><script>globalThis.foreignProof = fetch("dsh-app://app/foreign-check", { mode: "no-cors" }).then(() => true).catch(() => true)</script>', { headers: { 'content-type': 'text/html' } })
      }
      return new Response(null, { status: 404 })
    })
    protocol.handle('dsh-app', async request => {
      const url = new URL(request.url)
      if (url.hostname !== 'app') return new Response(null, { status: 404 })
      if (url.pathname === '/') return new Response('<!doctype html><title>Plugin frame fixture</title>', { headers: { 'content-type': 'text/html' } })
      const response = await forwardWebRequest(request, host, cookie, token)
      observed.push({ path: url.pathname, status: response.status })
      return response
    })
    const options = { show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } }
    window = new BrowserWindow(options)
    installWindowNavigationGuards(window.webContents, { primary: true, openExternal() {} })
    window.webContents.on('will-frame-navigate', (event) => {
      if (event.defaultPrevented) preventedSubFrames.push(`nav:${event.url}`)
    })
    window.webContents.on('will-redirect', (event) => {
      if (event.defaultPrevented) preventedSubFrames.push(`redirect:${event.url}`)
    })
    stage = 'owned main frame'
    await window.loadURL('dsh-app://app/')
    assert.equal(await window.webContents.executeJavaScript('fetch("/main-check").then(response => response.status)'), 200)
    stage = 'same-origin iframe navigation and resources'
    await window.webContents.executeJavaScript(`new Promise(resolve => {
      const frame = document.createElement('iframe'); frame.id = 'plugin-frame';
      frame.sandbox = 'allow-scripts allow-same-origin'; frame.src = '/studio/';
      frame.addEventListener('load', resolve, { once: true }); document.body.append(frame)
    }).then(() => true)`)
    const child = await window.webContents.executeJavaScript(`(async () => {
      const frame = document.getElementById('plugin-frame');
      return { title: frame.contentDocument.querySelector('#frame-proof')?.textContent,
        color: frame.contentWindow.getComputedStyle(frame.contentDocument.querySelector('#frame-proof')).color,
        data: await frame.contentWindow.frameProof }
    })()`)
    assert.deepEqual(child, { title: 'Plugin frame loaded', color: 'rgb(1, 2, 3)', data: { status: 200, body: 'authenticated fixture' } })
    for (const path of ['/main-check', '/studio/', '/studio/frame.js', '/studio/style.css', '/studio/data']) {
      assert.ok(forwarded.includes(path), `Host did not receive ${path}`)
      assert.ok(observed.some(request => request.path === path && request.status === 200), `Expected 200 for ${path}`)
    }
    stage = 'cross-origin loopback iframe navigation and redirect'
    const loopbackInitial = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('loopback iframe timed out')), 10_000)
      const onMessage = (event) => {
        if (event.data?.kind !== 'loopback-panel') return
        clearTimeout(timer); window.removeEventListener('message', onMessage); resolve(event.data)
      }
      window.addEventListener('message', onMessage)
      const frame = document.createElement('iframe'); frame.id = 'loopback-frame'
      frame.src = ${JSON.stringify(`${pluginOrigin}/__bili/?embed=1&lang=zh#/session/s1`)}
      document.body.append(frame)
    })`)
    assert.deepEqual(loopbackInitial, {
      kind: 'loopback-panel',
      path: '/__bili/?embed=1&lang=zh#/session/s1',
      title: 'Loopback panel loaded',
      hasBridge: false,
      appFetchStatus: '403',
      workerFetchStatus: '403',
    })
    assert.ok(!forwarded.includes('/loopback-probe'), 'Loopback iframe must never reach the authenticated Host')
    assert.ok(!forwarded.includes('/loopback-worker-probe'), 'Loopback iframe Worker must never reach the authenticated Host')
    const loopbackRedirect = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('loopback redirect iframe timed out')), 10_000)
      const onMessage = (event) => {
        if (event.data?.kind !== 'loopback-panel') return
        clearTimeout(timer); window.removeEventListener('message', onMessage); resolve(event.data)
      }
      window.addEventListener('message', onMessage)
      const frame = document.createElement('iframe'); frame.id = 'loopback-redirect-frame'
      frame.src = ${JSON.stringify(`${pluginOrigin}/__bili`)}
      document.body.append(frame)
    })`)
    assert.equal(loopbackRedirect.path, '/__bili/?from=redirect')
    assert.equal(loopbackRedirect.title, 'Loopback panel loaded')
    stage = 'blocked external sub-frame navigation and redirect'
    await window.webContents.executeJavaScript(`new Promise(resolve => {
      const ext = document.createElement('iframe'); ext.src = 'https://foreign.example/blocked'
      const redir = document.createElement('iframe'); redir.src = ${JSON.stringify(`${pluginOrigin}/external-redirect`)}
      document.body.append(ext, redir)
      setTimeout(resolve, 400)
    })`)
    assert.ok(preventedSubFrames.includes('nav:https://foreign.example/blocked'), `Expected external sub-frame nav to be blocked: ${JSON.stringify(preventedSubFrames)}`)
    assert.ok(preventedSubFrames.includes('redirect:https://foreign.example/blocked'), `Expected external sub-frame redirect to be blocked: ${JSON.stringify(preventedSubFrames)}`)
    stage = 'isolated shell partition rejection'
    shellWindow = new BrowserWindow({ show: false, webPreferences: { partition: SHELL_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } })
    installWindowNavigationGuards(shellWindow.webContents, { primary: false, openExternal() {} })
    shellWindow.webContents.on('will-frame-navigate', (event) => {
      if (event.defaultPrevented) shellPreventedSubFrames.push(event.url)
    })
    await shellWindow.loadURL('dsh-app://shell/foreign/')
    await shellWindow.webContents.executeJavaScript('globalThis.foreignProof')
    const hitsBeforeShell = pluginHits.length
    await shellWindow.webContents.executeJavaScript(`new Promise(resolve => {
      const frame = document.createElement('iframe'); frame.src = ${JSON.stringify(`${pluginOrigin}/__bili/?from=shell`)}
      document.body.append(frame)
      setTimeout(resolve, 300)
    })`)
    assert.ok(shellPreventedSubFrames.includes(`${pluginOrigin}/__bili/?from=shell`), `Expected shell loopback sub-frame to be blocked: ${JSON.stringify(shellPreventedSubFrames)}`)
    assert.equal(pluginHits.length, hitsBeforeShell, 'Shell window must not request loopback sub-frame')
    assert.ok(shellObserved.some(request => request.host === 'app' && request.path === '/foreign-check' && request.status === 403))
    assert.ok(!forwarded.includes('/foreign-check'))
    stage = 'redirect credential stripping'
    assert.equal(await window.webContents.executeJavaScript('fetch("/redirect").then(response => response.text())'), 'redirected')
    assert.equal(redirected.length, 1)
    assert.equal(redirected[0]['x-dsh-desktop-renderer'], undefined)
    assert.equal(redirected[0].cookie, undefined)
    console.log('Plugin frame navigation metadata:', JSON.stringify(observed))
    console.log('Shell partition rejection metadata:', JSON.stringify(shellObserved))
    console.log('Prevented sub-frame metadata:', JSON.stringify({ primary: preventedSubFrames, shell: shellPreventedSubFrames }))
    console.log('Next plugin frames passed: owned main frame, same-origin & loopback iframe navigation/redirect, blocked external & shell sub-frames, isolated shell 403, redirected credentials stripped.')
  } catch (error) {
    console.error(`Plugin frame check failed at ${stage}:`, error)
    code = 1
  } finally {
    clearTimeout(deadline)
    shellWindow?.destroy()
    window?.destroy()
    pluginServer.closeAllConnections()
    await new Promise(resolve => pluginServer.close(resolve))
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    app.exit(code)
  }
}

async function verify() {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const home = mkdtempSync(join(tmpdir(), 'dsh-next-protocol-'))
  app.setPath('userData', home)
  protocol.registerSchemesAsPrivileged([{ scheme: 'dsh-app', privileges: {
    standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
  } }])
  const runtime = new NextDesktopRuntime({ root, home, executable: process.execPath, addresses: () => [],
    certificate: async () => { throw new Error('Protocol checks must not expose a LAN listener') },
    onFailure() {}, onChange() {}, onRestart() {}, onTerminal() {}, onNotification() {},
  })
  let window
  let shellWindow
  let exitCode = 0
  const observed = []
  const shellObserved = []
  let stage = 'Electron ready'
  const deadline = setTimeout(() => { console.error(`Native protocol check timed out: ${stage}`); app.exit(1) }, 60_000)
  try {
    await app.whenReady()
    stage = 'Host startup'
    runtime.initialize()
    runtime.profiles.ensure('desktop')
    runtime.profiles.setFeatures('desktop', { market: true, remoteControl: false })
    await runtime.start()
    const { url, cookie, token } = runtime.auth
    const browser = await fetch(new URL(url).origin, { headers: { cookie } })
    assert.equal(browser.status, 403, 'The test must keep ordinary browser access disabled')
    await browser.body?.cancel()
    // The fixture index goes through the real document path so it carries the application boot script.
    const webRoot = join(home, 'web')
    mkdirSync(webRoot)
    writeFileSync(join(webRoot, 'index.html'), '<!doctype html><html><head><title>Next protocol fixture</title></head><body></body></html>')
    const shellSession = session.fromPartition(SHELL_PARTITION)
    shellSession.protocol.handle('dsh-app', async request => {
      const target = new URL(request.url)
      if (target.hostname !== 'shell') {
        shellObserved.push({ host: target.hostname, path: target.pathname, status: 403 })
        return new Response(null, { status: 403 })
      }
      return new Response('<!doctype html><html><head><title>Shell fixture</title></head><body></body></html>', { headers: { 'content-type': 'text/html' } })
    })
    protocol.handle('dsh-app', async request => {
      const target = new URL(request.url)
      if (target.hostname !== 'app') return new Response(null, { status: 404 })
      if (target.pathname === '/') return serveWebDocument(request, webRoot)
      const response = await forwardWebRequest(request, url, cookie, token)
      observed.push({ method: request.method, path: target.pathname, origin: request.headers.get('origin'), status: response.status })
      return response
    })
    window = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } })
    stage = 'renderer load'
    await window.loadURL('dsh-app://app/')
    const call = async (path, body) => {
      const result = await window.webContents.executeJavaScript(`(async () => {
        const response = await fetch(${JSON.stringify(`/api/community-market/${path}`)}, {
          method: ${JSON.stringify(body === undefined ? 'GET' : 'POST')}, referrerPolicy: 'no-referrer',
          headers: { 'content-type': 'application/json' },
          ${body === undefined ? '' : `body: ${JSON.stringify(JSON.stringify(body))},`}
        });
        return { status: response.status, body: await response.text() };
      })()`)
      assert.equal(result.status, 200, result.body)
      return JSON.parse(result.body)
    }
    stage = 'native Market requests'
    const state = await call('state')
    const key = state.builtIns[0].key
    const added = await call('sources', { action: 'add-builtin', key })
    const sourceRecordId = added.sources.find(source => source.builtInProviderKey === key).sourceRecordId
    const selected = await call('sources', { action: 'select', sourceRecordId })
    assert.equal(selected.sources.find(source => source.sourceRecordId === sourceRecordId)?.enabled, true)
    const removed = await call('sources', { action: 'remove', sourceRecordId })
    assert.equal(removed.sources.some(source => source.sourceRecordId === sourceRecordId), false)
    console.log('Native protocol request metadata:', JSON.stringify(observed))

    // Aligned with upstream Desktop: blob-URL dedicated Workers reach forwardWebRequest directly
    // without requiring a page-owned upload shim or webRequest marker.
    stage = 'background file upload'
    const upload = 'api/session/uploadFileBinary?sessionId=verify-protocol-missing&name=probe.txt'
    const uploadWorker = `self.onmessage = event => {
      const xhr = new XMLHttpRequest(); xhr.open('POST', event.data); xhr.withCredentials = true
      xhr.setRequestHeader('content-type', 'application/octet-stream')
      xhr.onload = () => postMessage({ status: xhr.status, body: xhr.responseText })
      xhr.onerror = () => postMessage({ status: 0, body: '' })
      xhr.send(new Blob(['probe']))
    }`
    const workerResult = await window.webContents.executeJavaScript(`new Promise(resolve => {
      const source = URL.createObjectURL(new Blob([${JSON.stringify(uploadWorker)}], { type: 'text/javascript' }))
      const worker = new Worker(source); URL.revokeObjectURL(source)
      worker.onmessage = event => { worker.terminate(); resolve(event.data) }
      worker.postMessage(new URL(${JSON.stringify(upload)}, document.baseURI).href)
    })`)
    assert.equal(workerResult.status, 200, workerResult.body)
    // A business error from the upload route itself proves the Worker upload body reached the Host.
    assert.equal(JSON.parse(workerResult.body).error?.code, 'session/not-found', workerResult.body)
    console.log('Native upload metadata:', JSON.stringify({ request: observed.at(-1), body: workerResult.body }))

    // Aligned with upstream Desktop: `<a download>` flows directly through protocol.handle -> forwardWebRequest
    // into Chromium's native download manager without main-process will-download takeover.
    stage = 'native application route download'
    const downloads = join(home, 'downloads')
    mkdirSync(downloads)
    const createdSession = await window.webContents.executeJavaScript(`(async () => {
      const response = await fetch('/api/session/create', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'verify-dl', method: 'session/create', payload: { args: { request: { cwd: ${JSON.stringify(home)} } } } }),
      });
      return { status: response.status, body: await response.text() };
    })()`)
    assert.equal(createdSession.status, 200, createdSession.body)
    const sessionId = JSON.parse(createdSession.body).result?.value?.sessionId
    assert.ok(sessionId, createdSession.body)

    const downloadThroughChromium = (path, fallbackName) => new Promise((resolve, reject) => {
      session.defaultSession.once('will-download', (_event, item) => {
        const destination = join(downloads, item.getFilename() || fallbackName)
        item.setSavePath(destination)
        item.once('done', (_doneEvent, state) => {
          resolve({ state, destination, filename: item.getFilename() })
        })
      })
      void window.webContents.executeJavaScript(`(() => {
        const anchor = document.createElement('a'); anchor.href = ${JSON.stringify(path)}; anchor.download = ${JSON.stringify(fallbackName)}; anchor.click()
      })()`).catch(reject)
    })

    const marketDownload = await downloadThroughChromium('api/community-market/state', 'market-state.json')
    assert.equal(marketDownload.state, 'completed')
    const saved = JSON.parse(readFileSync(marketDownload.destination, 'utf8'))
    assert.equal(saved.builtIns[0].key, key)

    const exportRoute = `api/session.export?sessionId=${encodeURIComponent(sessionId)}&includeDescendants=true`
    const headStatus = await window.webContents.executeJavaScript(`fetch(${JSON.stringify(exportRoute)}, { method: 'HEAD' }).then(r => r.status)`)
    assert.equal(headStatus, 200)
    const zipDownload = await downloadThroughChromium(exportRoute, `dsh-session-${sessionId}.zip`)
    assert.equal(zipDownload.state, 'completed')
    const zipBytes = readFileSync(zipDownload.destination)
    assert.ok(zipBytes.length > 0, 'Exported session ZIP must be non-empty')
    assert.equal(zipBytes.subarray(0, 4).toString('hex'), '504b0304', 'Exported session download must be a valid ZIP archive')

    const missingHead = await window.webContents.executeJavaScript(`fetch('api/session.export?sessionId=verify-protocol-missing', { method: 'HEAD' }).then(r => r.status)`)
    assert.equal(missingHead, 404)
    console.log('Native download metadata:', JSON.stringify({ marketBytes: readFileSync(marketDownload.destination).length, zipBytes: zipBytes.length, observed: observed.slice(-4) }))

    // Shell windows live in their own isolated partition and cannot reach dsh-app://app.
    stage = 'isolated shell page rejection'
    shellWindow = new BrowserWindow({ show: false, webPreferences: { partition: SHELL_PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false } })
    await shellWindow.loadURL('dsh-app://shell/')
    await shellWindow.webContents.executeJavaScript(`fetch('dsh-app://app/api/community-market/sources', {
      method: 'POST', mode: 'no-cors', referrerPolicy: 'no-referrer',
      body: ${JSON.stringify(JSON.stringify({ action: 'add-builtin', key }))},
    }).catch(() => {})`)
    assert.ok(shellObserved.some(request => request.host === 'app' && request.path === '/api/community-market/sources' && request.status === 403))
    assert.equal((await call('state')).sources.some(source => source.builtInProviderKey === key), false)
    console.log('Next native protocol check passed: renderer source mutations, Worker file uploads, native Chromium ZIP downloads and shell-partition isolation.')
  } catch (error) {
    console.error(error)
    exitCode = 1
  } finally {
    clearTimeout(deadline)
    shellWindow?.destroy()
    window?.destroy()
    await runtime.close()
    rmSync(home, { recursive: true, force: true })
    app.exit(exitCode)
  }
}

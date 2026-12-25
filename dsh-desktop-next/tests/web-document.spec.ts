import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { APP_BOOT_SCRIPT, authenticateWebHost, DesktopHostAuthError, forwardWebRequest, loadingStyle, serveWebDocument } from '../src/web-document.ts'
import { NATIVE_ACCESS_HEADER } from '../src/desktop-contract.ts'

const roots: string[] = []
const NATIVE_TOKEN = 'native-token'
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('serves the Web entry and assets without starting or contacting a Host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-web-'))
  roots.push(root)
  await mkdir(join(root, 'assets'))
  await writeFile(join(root, 'index.html'), '<html><head></head><body><script src="assets/entry.js"></script></body></html>')
  await writeFile(join(root, 'assets/entry.js'), 'globalThis.entryLoaded = true')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const response = await serveWebDocument(new Request('dsh-app://app/'), root)
  const html = await response.text()
  expect(html.indexOf(APP_BOOT_SCRIPT)).toBeGreaterThan(0)
  expect(html.indexOf('Promise.withResolvers()')).toBeLessThan(html.indexOf('assets/entry.js'))
  expect(html).not.toContain('__DSH_FILE_UPLOAD__')
  expect(await serveWebDocument(new Request('dsh-app://app/'), root, false).then(r => r.text())).not.toContain('__DSH_BOOT_READY__')
  expect(await (await serveWebDocument(new Request('dsh-app://app/assets/entry.js'), root)).text()).toContain('entryLoaded')
  expect(fetch).not.toHaveBeenCalled()
  expect((await serveWebDocument(new Request('dsh-app://app/%2e%2e%2fprivate'), root)).status).toBe(403)
  expect((await serveWebDocument(new Request('dsh-app://app/missing.js'), root)).status).toBe(404)
})

it('styles the startup loading screen white for light, black for dark, and system-following with a light fallback by default', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-web-'))
  roots.push(root)
  await writeFile(join(root, 'index.html'), '<html><head></head><body><div id="root"></div></body></html>')

  const systemHtml = await (await serveWebDocument(new Request('dsh-app://app/'), root)).text()
  expect(systemHtml).toContain(loadingStyle('system'))
  expect(systemHtml).toContain('color-scheme: light; background: #fff !important;')
  expect(systemHtml).toContain('@media (prefers-color-scheme: dark)')
  expect(systemHtml).toContain('color-scheme: dark; background: #000 !important;')

  const lightHtml = await (await serveWebDocument(new Request('dsh-app://app/'), root, true, 'light')).text()
  expect(lightHtml).toContain(loadingStyle('light'))
  expect(lightHtml).toContain('color-scheme: light; background: #fff !important;')
  expect(lightHtml).not.toContain('@media (prefers-color-scheme: dark)')
  expect(lightHtml).not.toContain('html:not([data-ds-theme-source]):has(#root:empty)')
  expect(lightHtml).toContain('body[data-ds-dark-theme] [data-dsh-boot]')

  const darkHtml = await (await serveWebDocument(new Request('dsh-app://app/'), root, true, 'dark')).text()
  expect(darkHtml).toContain(loadingStyle('dark'))
  expect(darkHtml).not.toContain('@media (prefers-color-scheme: dark)')
  expect(darkHtml).toContain('html:not([data-ds-theme-source]):has(#root:empty), html:not([data-ds-theme-source]):has([data-dsh-boot]) { color-scheme: dark; background: #000 !important; }')
})

it('requires the Host authentication exchange and retains only its cookie value', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 303, headers: { 'set-cookie': 'session=owned; HttpOnly; SameSite=Strict' } }))
    .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
    .mockResolvedValueOnce(new Response('Browser login temporarily unavailable. Retry the request.\n', { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 303 }))
  vi.stubGlobal('fetch', fetch)
  expect(await authenticateWebHost('http://127.0.0.1:1234/?token=owned')).toBe('session=owned')

  await expect(authenticateWebHost('http://127.0.0.1:1234/')).rejects.toMatchObject({
    name: 'DesktopHostAuthError',
    status: 401,
    reason: 'authentication-failed',
    message: expect.stringContaining('Desktop Host authentication failed (HTTP 401)'),
  })

  await expect(authenticateWebHost('http://127.0.0.1:1234/?token=owned')).rejects.toSatisfy((error: unknown) => {
    expect(error).toBeInstanceOf(DesktopHostAuthError)
    const authError = error as DesktopHostAuthError
    expect(authError.status).toBe(503)
    expect(authError.reason).toBe('storage-unavailable')
    expect(authError.detail).toBe('Browser login temporarily unavailable. Retry the request.')
    expect(authError.message).toContain('login storage unavailable')
    expect(authError.message).not.toContain('authentication failed')
    return true
  })

  await expect(authenticateWebHost('http://127.0.0.1:1234/?token=owned')).rejects.toMatchObject({
    name: 'DesktopHostAuthError',
    status: 303,
    reason: 'authentication-failed',
    message: expect.stringContaining('HTTP 303'),
  })
})

it.each(['', '&ws=app%2Finspector%2Fdevtools%2Fcdp', '&wss=foreign.example%2Fcdp', '&ws=old&ws=duplicate'])(
  'adapts the official Inspector entry to the current Host without changing CSP (%s)', async extra => {
    const fetch = vi.fn().mockResolvedValue(new Response('official frontend'))
    vi.stubGlobal('fetch', fetch)
    const request = new Request('dsh-app://app/inspector/devtools/devtools_app.html?disableLocaleInfoBar=true&clientSourceId=client%2Fone&clientSourceId=client-two&panel=network' + extra)
    const host = 'http://127.0.0.1:1234/?token=secret'
    const response = await forwardWebRequest(request, host, 'session=owned', NATIVE_TOKEN)
    expect(response.status).toBe(302)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(fetch).not.toHaveBeenCalled()
    const location = response.headers.get('location')!
    expect(location).not.toContain('secret')
    const entry = new URL(location)
    expect(entry.protocol).toBe('dsh-app:')
    expect(entry.host).toBe('app')
    expect(entry.searchParams.has('wss')).toBe(false)
    expect(entry.searchParams.get('panel')).toBe('network')
    const socket = new URL('ws://' + entry.searchParams.get('ws'))
    expect(socket.origin).toBe('ws://127.0.0.1:1234')
    expect(socket.pathname).toBe('/inspector/devtools/cdp')
    expect(socket.searchParams.getAll('clientSourceId')).toEqual(['client/one', 'client-two'])
    // Execute the published connector to catch changes to its supported query contract.
    const assets = new URL('./lib/devtools/', import.meta.resolve('@deepseek-ai/dsh-experimental-inspector/package.json'))
    const replaceState = vi.fn()
    runInNewContext(readFileSync(fileURLToPath(new URL('connect.js', assets)), 'utf8'), {
      URL, window: { location: { href: location }, localStorage: { setItem() {} }, history: { state: null, replaceState } },
    })
    expect(new URL(replaceState.mock.calls[0]![2]).searchParams.get('ws')).toBe(entry.searchParams.get('ws'))
    const html = readFileSync(fileURLToPath(new URL('devtools_app.html', assets)), 'utf8')
    expect(html).toMatch(/connect-src[^;]*ws:\/\/127\.0\.0\.1:\*/u)
    // Redirect settles after one hop; the official document is forwarded normally.
    expect(await (await forwardWebRequest(new Request(location), host, 'session=owned', NATIVE_TOKEN)).text()).toBe('official frontend')
    expect(fetch).toHaveBeenCalledTimes(1)
  },
)

it('keeps Inspector adaptation behind origin and capability checks', async () => {
  const request = new Request('dsh-app://app/inspector/devtools/devtools_app.html')
  expect((await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'session=owned', '')).status).toBe(403)
  const foreign = new Request(request.url, { headers: { origin: 'https://foreign.example' } })
  expect((await forwardWebRequest(foreign, 'http://127.0.0.1:1234/', 'session=owned', NATIVE_TOKEN)).status).toBe(403)
})

it.each(['http://foreign.example:1234/', 'https://127.0.0.1:1234/', 'http://user:pass@127.0.0.1:1234/'])(
  'does not create an Inspector connection to an unexpected Host %s', async host => {
    expect((await forwardWebRequest(new Request('dsh-app://app/inspector/devtools/devtools_app.html'), host, 'c', NATIVE_TOKEN)).status).toBe(503)
  },
)

it('forwards upload bytes and cancellation with Host credentials while keeping the response streaming', async () => {
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('stream')); controller.close() } })
  const fetch = vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-encoding': 'gzip', 'set-cookie': 'private' } }))
  vi.stubGlobal('fetch', fetch)
  const request = new Request('dsh-app://app/api/upload?name=file', {
    method: 'POST', body: 'upload bytes', headers: { origin: 'dsh-app://app', cookie: 'untrusted', [NATIVE_ACCESS_HEADER]: 'caller-forged' },
  })
  const response = await forwardWebRequest(request, 'http://127.0.0.1:1234/?token=secret', 'session=owned', NATIVE_TOKEN)
  const [target, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit]
  expect(target.href).toBe('http://127.0.0.1:1234/api/upload?name=file')
  expect(new Headers(init.headers).get('cookie')).toBe('session=owned')
  expect(new Headers(init.headers).get(NATIVE_ACCESS_HEADER)).toBe(NATIVE_TOKEN)
  expect(new Headers(init.headers).get('origin')).toBe('http://127.0.0.1:1234')
  expect(init.signal).toBe(request.signal)
  expect(init.body).toBe(request.body)
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(response.headers.get('content-encoding')).toBeNull()
  expect(await response.text()).toBe('stream')
})

it('drops connection-level headers the Host wrote for its own transport', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('body', { headers: {
    'transfer-encoding': 'chunked', connection: 'keep-alive', 'keep-alive': 'timeout=5', trailer: 'x', te: 'trailers',
    'content-type': 'text/plain', 'cache-control': 'no-cache', etag: '"1"',
  } }))
  vi.stubGlobal('fetch', fetch)
  const response = await forwardWebRequest(new Request('dsh-app://app/api/read'), 'http://127.0.0.1:1234/', 'session=owned', NATIVE_TOKEN)
  for (const name of ['transfer-encoding', 'connection', 'keep-alive', 'trailer', 'te']) expect(response.headers.get(name)).toBeNull()
  expect(response.headers.get('content-type')).toBe('text/plain')
  expect(response.headers.get('cache-control')).toBe('no-cache')
  expect(response.headers.get('etag')).toBe('"1"')
})

it('replaces the immutable cache header of plugin bundles with no-store and leaves other routes alone', async () => {
  const immutable = 'public, max-age=31536000, immutable'
  const fetch = vi.fn().mockImplementation(async () => new Response('js', { headers: { 'cache-control': immutable } }))
  vi.stubGlobal('fetch', fetch)
  const bundle = await forwardWebRequest(new Request('dsh-app://app/plugins/??a/client.js&rev=1'), 'http://127.0.0.1:1234/', 'c', NATIVE_TOKEN)
  expect(bundle.headers.get('cache-control')).toBe('no-store')
  const chunk = await forwardWebRequest(new Request('dsh-app://app/plugins/a/client.x.js?rev=1'), 'http://127.0.0.1:1234/', 'c', NATIVE_TOKEN)
  expect(chunk.headers.get('cache-control')).toBe('no-store')
  const asset = await forwardWebRequest(new Request('dsh-app://app/api/plugins/list'), 'http://127.0.0.1:1234/', 'c', NATIVE_TOKEN)
  expect(asset.headers.get('cache-control')).toBe(immutable)
})

it.each(['https://other.example', 'dsh-app://shell', 'null'])(
  'refuses foreign origin %s without forwarding its request', async origin => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const request = new Request('dsh-app://app/api/read', { headers: { origin } })
    const response = await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'session=owned', NATIVE_TOKEN)
    expect(response.status).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
  },
)

it.each(['http://127.0.0.1:18788', 'http://localhost:3000', 'https://other.example', 'dsh-app://shell', 'null'])(
  'refuses foreign or opaque initiatorOrigin %s even when the Origin header is absent', async initiatorOrigin => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const request = Object.assign(new Request('dsh-app://app/api/read', { method: 'POST', body: '{}' }), { initiatorOrigin })
    const response = await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'session=owned', NATIVE_TOKEN)
    expect(response.status).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
  },
)

it('forwards requests initiated by dsh-app://app when initiatorOrigin matches', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('{}'))
  vi.stubGlobal('fetch', fetch)
  const request = Object.assign(new Request('dsh-app://app/api/read', { method: 'POST', body: '{}' }), { initiatorOrigin: 'dsh-app://app' })
  const response = await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'session=owned', NATIVE_TOKEN)
  expect(response.status).toBe(200)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it.each(['/api/community-market/sources', '/api/community-market/operations/preview', '/api/community-market/operations/execute', '/dsh-market/update', '/other-plugin/mutation', '/api/session.export?sessionId=s1'])('forwards application route %s without an Origin header and attaches outbound Host credentials', async path => {
  const fetch = vi.fn().mockResolvedValue(new Response('{}'))
  vi.stubGlobal('fetch', fetch)
  const request = new Request(`dsh-app://app${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })
  const response = await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'session=owned', NATIVE_TOKEN)
  expect(response.status).toBe(200)
  const headers = new Headers(fetch.mock.calls[0]![1].headers)
  expect(headers.get('origin')).toBe('http://127.0.0.1:1234')
  expect(headers.get('sec-fetch-site')).toBe('same-origin')
  expect(headers.get('cookie')).toBe('session=owned')
  expect(headers.get(NATIVE_ACCESS_HEADER)).toBe(NATIVE_TOKEN)
})

it('refuses forwarding when no native capability token is available', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const request = new Request('dsh-app://app/api/community-market/operations/preview', { method: 'POST', headers: { origin: 'dsh-app://app' }, body: '{}' })
  expect((await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'session=owned', '')).status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
})

it.each(['dsh-app://shell/api/read', 'dsh-app://app:1234/api/read', 'https://app/api/read'])(
  'does not forward credentials for another request authority: %s', async url => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const request = new Request(url)
    expect((await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'session=owned', NATIVE_TOKEN)).status).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
  },
)

it('rejects a request URL carrying embedded credentials', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const request = { url: 'dsh-app://user:pass@app/api/read', headers: new Headers(), method: 'GET', body: null, signal: new AbortController().signal } as unknown as Request
  expect((await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'session=owned', NATIVE_TOKEN)).status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
})

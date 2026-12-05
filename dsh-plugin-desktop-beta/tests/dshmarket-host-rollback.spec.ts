import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

interface RouteRuntimeResult {
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly cancelled: boolean
  readonly stdout: string
  readonly stderr: string
}

interface MarketCommandRuntime {
  runPlugin(profile: string, args: string[]): Promise<RouteRuntimeResult>
  probePnpm(): Promise<boolean>
  provisionPnpm(): Promise<{ ok: boolean; hint?: string }>
  cancelActive(): boolean
}

type MarketRoute = (request: object, response: object) => void | Promise<void>

const registryFetch = vi.fn<typeof fetch>()

const temporaryProfiles: string[] = []

afterEach(() => {
  registryFetch.mockReset()
  for (const profile of temporaryProfiles.splice(0)) rmSync(profile, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function writeProfileManifest(profileDir: string, manifest: object): void {
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function installMarketFixture(profileDir: string, options: { validPatch: boolean }): void {
  const packageDir = join(profileDir, 'node_modules', 'dshmarket')
  mkdirSync(join(packageDir, 'lib'), { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: 'dshmarket',
    version: '9999.0.0',
    main: './lib/index.js',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  writeFileSync(join(packageDir, 'lib', 'index.js'), 'export default {}\n')
  if (options.validPatch) writeFileSync(join(packageDir, 'cordis.patch.yml'), '[]\n')
}

async function mountUpdateRoute(
  profileDir: string,
  commandRuntime: MarketCommandRuntime,
): Promise<{ route: MarketRoute; dispose: () => void }> {
  const require = createRequire(import.meta.url)
  const manifest = require.resolve('dshmarket/package.json')
  const marketDir = dirname(manifest)
  // dshmarket carries its own nested undici 7 under DSH 0.2.3 (which uses undici 8),
  // so mocking bare 'undici' does not reach dshmarket's transport; mock its net module directly.
  vi.doMock(join(marketDir, 'lib', 'net.js'), async importOriginal => ({
    ...await importOriginal<Record<string, unknown>>(),
    marketFetch: registryFetch,
  }))
  const loaded = await import(join(marketDir, 'lib', 'routes.js')) as {
    mountMarketRoutes: (
      host: object,
      config: { profile: string; profileDirectory: string; allowRestart: boolean; region?: string },
      commandRuntime: MarketCommandRuntime,
      agentsLookup: () => { list(): unknown[] },
    ) => () => void
  }
  const routes = new Map<string, MarketRoute>()
  const dispose = loaded.mountMarketRoutes({
    webServer: {
      register(route: { path: string; handler: MarketRoute }) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    loader: { entries: () => [] },
    plugin: () => ({ await: async () => undefined, dispose: () => undefined }),
  }, { profile: 'desktop', profileDirectory: profileDir, allowRestart: false, region: 'global' }, commandRuntime, () => ({ list: () => [] }))
  const route = routes.get('/dsh-market/update')
  if (route === undefined) throw new Error('update route was not registered')
  return { route, dispose }
}

async function invokeUpdate(route: MarketRoute): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = Object.assign(Readable.from([JSON.stringify({ name: 'dshmarket', force: true })]), {
    method: 'POST',
    url: '/dsh-market/update',
    headers: { origin: 'http://localhost', host: 'localhost' },
  })
  let status = 0
  let body = ''
  await route(request, {
    writeHead(code: number) { status = code },
    end(chunk?: string) { body = chunk ?? '' },
  })
  return { status, body: JSON.parse(body) as Record<string, unknown> }
}

describe('host-provided dshmarket rollback patch', () => {
  it('avoids false lockfile rollback errors when a host-provided market update fails before writing node_modules', async () => {
    registryFetch.mockImplementation(async () => new Response(
      JSON.stringify({ version: '9999.0.0' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const profileDir = mkdtempSync(join(tmpdir(), 'dshmarket-host-unexpected-store-'))
    temporaryProfiles.push(profileDir)
    vi.stubEnv('DSH_HOME', join(profileDir, 'empty-home'))
    const initialManifest = {
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['dshmarket'] } },
    }
    const initialLockfile = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n"
    writeProfileManifest(profileDir, initialManifest)
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), initialLockfile)
    const runPlugin = vi.fn(async (_profile: string, _args: string[]): Promise<RouteRuntimeResult> => ({
      exitCode: 1,
      timedOut: false,
      cancelled: false,
      stdout: '',
      stderr: 'ERR_PNPM_UNEXPECTED_STORE  Unexpected store location\nThe dependencies at "C:\\\\profile\\\\node_modules" are currently linked from the store at "C:\\\\store\\\\v10".\npnpm now wants to use the store at "C:\\\\store\\\\v10\\\\v11" to link dependencies.',
    }))
    const { route, dispose } = await mountUpdateRoute(profileDir, {
      runPlugin,
      probePnpm: async () => true,
      provisionPnpm: async () => ({ ok: true }),
      cancelActive: () => false,
    })

    const result = await invokeUpdate(route)
    dispose()

    expect(result.status).toBe(502)
    expect(result.body).toMatchObject({ ok: false })
    expect(runPlugin.mock.calls.map(call => call[1][0]).filter(verb => verb !== 'store')).toEqual(['add'])
    expect(String(result.body.error)).not.toContain('无法证明精确来源')
    expect(String(result.body.error)).not.toContain('restoration of the previous build could not be verified')
    expect(String(result.body.error)).toContain('different pnpm major')
    expect(JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))).toEqual(initialManifest)
    expect(readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(initialLockfile)
  })

  it('removes a newly written profile copy and preserves the bundle declaration when trial validation fails', async () => {
    registryFetch.mockImplementation(async () => new Response(
      JSON.stringify({ version: '9999.0.0' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const profileDir = mkdtempSync(join(tmpdir(), 'dshmarket-host-trial-rollback-'))
    temporaryProfiles.push(profileDir)
    vi.stubEnv('DSH_HOME', join(profileDir, 'empty-home'))
    const initialManifest = {
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: { existing: '1.0.0' },
      dsh: { profile: { bundles: ['dshmarket'] } },
    }
    const initialLockfile = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n"
    writeProfileManifest(profileDir, initialManifest)
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), initialLockfile)
    const runPlugin = vi.fn(async (_profile: string, args: string[]): Promise<RouteRuntimeResult> => {
      if (args[0] === 'add') {
        writeProfileManifest(profileDir, {
          ...initialManifest,
          dependencies: { ...initialManifest.dependencies, dshmarket: '^9999.0.0' },
          dsh: { profile: { bundles: ['dshmarket'] } },
        })
        writeFileSync(join(profileDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      dshmarket:\n        version: 9999.0.0\n")
        installMarketFixture(profileDir, { validPatch: false })
      } else if (args[0] === 'remove' && args[1] === 'dshmarket') {
        rmSync(join(profileDir, 'node_modules', 'dshmarket'), { recursive: true, force: true })
        writeProfileManifest(profileDir, {
          ...initialManifest,
          dsh: { profile: { bundles: [] } },
        })
      }
      return { exitCode: 0, timedOut: false, cancelled: false, stdout: '', stderr: '' }
    })
    const { route, dispose } = await mountUpdateRoute(profileDir, {
      runPlugin,
      probePnpm: async () => true,
      provisionPnpm: async () => ({ ok: true }),
      cancelActive: () => false,
    })

    const result = await invokeUpdate(route)
    dispose()

    expect(result.status).toBe(502)
    expect(result.body).toMatchObject({ ok: false })
    expect(String(result.body.error)).toContain('the previous build was restored')
    expect(runPlugin).toHaveBeenCalledTimes(2)
    expect(runPlugin.mock.calls[1]?.[1]).toEqual(['remove', 'dshmarket'])
    expect(existsSync(join(profileDir, 'node_modules', 'dshmarket'))).toBe(false)
    expect(JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))).toEqual(initialManifest)
    expect(readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8')).toBe(initialLockfile)
  })

  it('keeps the host-provided market bundle declared when self-update is cancelled or hits EBUSY before writing', async () => {
    registryFetch.mockImplementation(async () => new Response(
      JSON.stringify({ version: '9999.0.0' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const initialManifest = {
      name: 'dsh-profile-desktop',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['dshmarket'] } },
    }

    for (const outcome of [
      { exitCode: null, timedOut: false, cancelled: true, stdout: '', stderr: '' },
      { exitCode: 1, timedOut: false, cancelled: false, stdout: '', stderr: 'EBUSY: resource busy or locked, rename' },
    ] satisfies RouteRuntimeResult[]) {
      const profileDir = mkdtempSync(join(tmpdir(), 'dshmarket-host-keep-bundle-'))
      temporaryProfiles.push(profileDir)
      vi.stubEnv('DSH_HOME', join(profileDir, 'empty-home'))
      writeProfileManifest(profileDir, initialManifest)
      const runPlugin = vi.fn(async (): Promise<RouteRuntimeResult> => outcome)
      const { route, dispose } = await mountUpdateRoute(profileDir, {
        runPlugin,
        probePnpm: async () => true,
        provisionPnpm: async () => ({ ok: true }),
        cancelActive: () => false,
      })

      const result = await invokeUpdate(route)
      dispose()

      expect(result.body.removedDeclaration).toBeUndefined()
      expect(JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))).toEqual(initialManifest)
    }
  })
})

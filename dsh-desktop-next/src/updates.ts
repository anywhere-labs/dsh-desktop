/** Main-process update ownership survives a stopped or broken Profile Host. */
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { checkForDesktopUpdate, type UpdateCheckResult, type UpdateRequest } from '../../dsh-plugin-desktop/src/update-checker.ts'
import { desktopUpdateFilename, downloadDesktopUpdate, type UpdateArtifactRequest } from '../../dsh-plugin-desktop/src/update-download.ts'
import { getOrCreateDesktopInstallationId } from '../../dsh-plugin-desktop/src/desktop-installation-id.ts'
import { atomicJson, privateDirectory, readPrivateFile } from './private-files.ts'
import { withUpdateArch, type UpdateArch } from './update-arch.ts'
import { updateDownloadFailure } from './update-failure.ts'
import type { NextUpdateState } from './update-state.ts'

export interface NextUpdateOptions {
  version: string
  platform: string
  packaged: boolean
  /** A Windows copy run from the portable ZIP: Setup cannot replace it, so its updates are downloaded by hand. */
  portable?: boolean
  userData: string
  /** Directory for downloaded installers; defaults to the update state directory in userData. */
  downloads?: string
  /** Native installer CPU: Mac hardware (including Rosetta) or the Windows process architecture. */
  arch?: UpdateArch
  /** Fetch adapter for the version check. */
  request: UpdateRequest
  /** Installer transport; it owns redirect following and its per-hop HTTPS check. */
  artifactRequest: UpdateArtifactRequest
  changed(): void
  available?(version: string): void
  log(error: unknown): void
  prepare(path: string, version: string, directory: string, signal: AbortSignal): Promise<void>
  install(): Promise<void>
}

export class NextUpdates {
  private state: NextUpdateState
  private result?: UpdateCheckResult
  private operation?: Promise<void>
  private controller?: AbortController
  private timer?: ReturnType<typeof setTimeout>
  private directory?: string
  private notifiedVersion?: string
  private cacheReady?: Promise<void>
  private disposed = false
  constructor(private readonly options: NextUpdateOptions) {
    const portable = options.portable === true
    this.state = { phase: 'idle', installable: options.packaged && ['darwin', 'win32'].includes(options.platform) && !portable,
      ...(portable ? { portable } : {}) }
  }
  snapshot(): NextUpdateState { return { ...this.state } }
  private get downloads(): string { return this.options.downloads ?? join(this.options.userData, 'next-updates') }
  private initializeCache(): Promise<void> {
    return this.cacheReady ??= (async () => {
      const cache = join(this.options.userData, 'next-updates')
      privateDirectory(cache)
      try {
        const text = readPrivateFile(join(cache, 'state.json'), 4096)
        const parsed = text ? JSON.parse(text) as { notifiedVersion?: unknown } : undefined
        if (typeof parsed?.notifiedVersion === 'string') this.notifiedVersion = parsed.notifiedVersion
      } catch (error) { this.options.log(error) }
      // One primary process owns this userData tree and the download directory. Clean our previous process's
      // completed installers/partial files; never delete arbitrary files there. Earlier releases downloaded
      // beside the update state, so clean that directory as well.
      for (const directory of new Set([cache, this.downloads])) {
        const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
          throw error
        })
        for (const entry of entries) {
          if (entry.isDirectory() && /^download-[A-Za-z0-9]+$/.test(entry.name)) {
            await rm(join(directory, entry.name), { recursive: true, force: true }).catch(this.options.log)
          }
        }
      }
    })().catch((error: unknown) => {
      // A temporary filesystem failure must not block every later check until restart.
      this.cacheReady = undefined
      throw error
    })
  }
  private recordNotifiedVersion(version: string): void {
    this.notifiedVersion = version
    try { atomicJson(join(this.options.userData, 'next-updates', 'state.json'), { notifiedVersion: version }) }
    catch (error) { this.options.log(error) }
  }
  private set(patch: Partial<NextUpdateState>): void {
    if (this.disposed) return
    this.state = { ...this.state, error: undefined, downloadFailure: undefined, ...patch }
    this.options.changed()
  }
  start(): void {
    // Linux checks too, although its packages are downloaded from the release page rather than installed here.
    if (!this.options.packaged || !['darwin', 'win32', 'linux'].includes(this.options.platform) || this.timer || this.disposed) return
    void this.initializeCache().catch(this.options.log)
    const poll = (): void => {
      if (this.disposed) return
      if (['idle', 'current', 'error'].includes(this.state.phase)) void this.check(true)
      this.timer = setTimeout(poll, 6 * 60 * 60_000); this.timer.unref()
    }
    this.timer = setTimeout(poll, 30_000); this.timer.unref()
  }
  private run(task: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.disposed) return Promise.resolve()
    if (this.operation) return this.operation
    this.controller = new AbortController()
    const signal = this.controller.signal
    this.operation = (async () => {
      try { await this.initializeCache(); signal.throwIfAborted(); await task(signal) }
      catch (error) { if (!signal.aborted) { this.options.log(error); this.set({ phase: 'error', error: 'download' }) } }
    })().finally(() => { this.operation = undefined; this.controller = undefined })
    return this.operation
  }
  /** Request options naming the CPU of this Mac or Windows build; unchanged where the platform names none. */
  private withArch(init: RequestInit): RequestInit {
    return (this.options.platform !== 'darwin' && this.options.platform !== 'win32') || this.options.arch === undefined
      ? init : withUpdateArch(init, this.options.arch)
  }
  private async query(signal: AbortSignal): Promise<UpdateCheckResult | null> {
    let installationId
    // The privacy policy names packaged macOS and Windows builds, portable copies included, as the ones that send the
    // installation UUID, so Linux checks without it.
    if (this.options.packaged && ['darwin', 'win32'].includes(this.options.platform)) {
      try { installationId = await getOrCreateDesktopInstallationId(this.options.userData) } catch (error) { this.options.log(error) }
    }
    return checkForDesktopUpdate({ currentVersion: this.options.version, channel: 'next', installationId,
      arch: this.options.arch ?? (process.arch === 'arm64' ? 'arm64' : 'x64'), request: (url, init) => this.options.request(url, this.withArch(init)), signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) })
  }
  check(background = false): Promise<void> {
    if (this.state.phase === 'ready' || this.state.phase === 'installing') return Promise.resolve()
    return this.run(async signal => {
      this.set({ phase: 'checking' })
      try {
        this.result = await this.query(signal) ?? undefined
        if (!this.result) { this.set({ phase: 'error', error: 'service', version: undefined }); return }
        this.set({ phase: this.result.status === 'update-available' ? 'available' : 'current', version: this.result.latestVersion })
        if (this.result.status === 'update-available') {
          if (background && this.result.latestVersion !== this.notifiedVersion) {
            this.recordNotifiedVersion(this.result.latestVersion)
            if (!this.disposed) this.options.available?.(this.result.latestVersion)
          } else if (!background && this.result.latestVersion !== this.notifiedVersion) {
            this.recordNotifiedVersion(this.result.latestVersion)
          }
        }
      } catch (error) { this.options.log(error); this.set({ phase: 'error', error: 'service' }) }
    })
  }
  download(): Promise<void> {
    if (!this.state.installable) {
      this.set({ phase: 'error', error: this.options.packaged ? 'unsupported' : 'development' }); return Promise.resolve()
    }
    if (this.state.phase === 'ready' || this.state.phase === 'installing') return Promise.resolve()
    return this.run(async signal => {
      let preparing = false
      try {
        // Recheck before a counted download; the service also pins targetVersion across races.
        this.set({ phase: 'checking' })
        const result = await this.query(signal)
        if (!result) { this.set({ phase: 'error', error: 'service' }); return }
        this.result = result
        if (result.status !== 'update-available') { this.set({ phase: 'current', version: result.latestVersion }); return }
        if (result.latestVersion !== this.notifiedVersion) this.recordNotifiedVersion(result.latestVersion)
        const platform = this.options.platform as 'darwin' | 'win32'
        const arch = this.options.arch ?? (process.arch === 'arm64' ? 'arm64' : 'x64')
        const downloads = this.downloads; await mkdir(downloads, { recursive: true, mode: 0o700 })
        if (this.directory) await rm(this.directory, { recursive: true, force: true })
        const directory = this.directory = await mkdtemp(join(downloads, 'download-'))
        this.set({ phase: 'downloading', version: result.latestVersion, received: 0, total: undefined })
        let lastProgress = 0
        const path = await downloadDesktopUpdate({ platform, version: result.latestVersion, channel: 'next',
          destinationPath: join(directory, desktopUpdateFilename(platform, result.latestVersion, 'next', arch)),
          request: (url, init) => this.options.artifactRequest(url, this.withArch(init)), expectedSha256: result.installerSha256?.[platform],
          signal: AbortSignal.any([signal, AbortSignal.timeout(60 * 60_000)]), onProgress: (received, total) => {
            if (Date.now() - lastProgress < 250 && received !== total) return
            lastProgress = Date.now(); this.set({ received, total })
          } })
        signal.throwIfAborted()
        preparing = true; this.set({ phase: 'preparing' })
        await this.options.prepare(path, result.latestVersion, directory, signal)
        signal.throwIfAborted()
        this.set({ phase: 'ready' })
      } catch (error) {
        this.options.log(error)
        const downloadFailure = preparing ? undefined : updateDownloadFailure(error)
        this.set({ phase: 'error', error: preparing ? 'prepare' : 'download', ...(downloadFailure === undefined ? {} : { downloadFailure }) })
      }
    })
  }
  async install(): Promise<void> {
    if (this.disposed || this.state.phase !== 'ready') return
    this.set({ phase: 'installing' })
    try { await this.options.install() }
    catch (error) { this.options.log(error); this.set({ phase: 'error', error: 'install' }) }
  }
  async dispose(keepInstaller = false): Promise<void> {
    this.disposed = true
    clearTimeout(this.timer)
    this.controller?.abort()
    await this.operation
    if (this.directory && !keepInstaller) await rm(this.directory, { recursive: true, force: true }).catch(this.options.log)
  }
}

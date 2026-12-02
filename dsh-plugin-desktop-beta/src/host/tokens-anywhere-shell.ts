/**
 * The Electron shell's half of the Tokens Anywhere sign-in, served to the Tokens Anywhere plugin as
 * `desktopTokensAnywhere` over the Host's IPC channel (see ../host-process.ts): the built-in sign-in window,
 * revealing local files in the file manager, and cleaning up the plugin's Profile model routes and
 * local credentials if the bundle is uninstalled while disabled or through `desktopPnpm.runPlugin`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef, type CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { SettingsForms, SettingsPathOp } from '@deepseek-ai/dsh-settings'
import { consumePendingTokensAnywhereInstall } from '../profiles.ts'

type Connection = Pick<NodeJS.Process, 'on' | 'off' | 'send' | 'connected'>

const TOKENS_ANYWHERE_PACKAGE = '@agents-anywhere/dsh-tokens-anywhere'
const PI_AI_ENTRY = 'llm-pi-ai'
const ANYWHERE_API_KEY_REF = 'TOKENS_ANYWHERE_API_KEY'
const ACCOUNT_RECORD = credentialKey('tokens-anywhere', 'account')
const MODELS_RECORD = credentialKey('tokens-anywhere', 'models')
const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')
const KNOWN_ANYWHERE_ROUTE_IDS = new Set([
  'tokens-anywhere-deepseek',
  'tokens-anywhere-claude',
  'tokens-anywhere-gpt',
  'tokens-anywhere-gemini',
  'tokens-anywhere-minimax',
  'tokens-anywhere-glm',
  'tokens-anywhere-kimi',
  'tokens-anywhere-grok',
  'tokens-anywhere',
  'tokens-anywhere-openai',
])
const UNINSTALL_UPDATE_GRACE_MS = 150
const MAX_HANDLED_IDS = 32
const CLEANUP_COORDINATION_KEY = Symbol.for('dsh-tokens-anywhere.uninstall-cleanup')

export class TokensAnywhereShell {
  private disposed = false
  private readonly closedListeners = new Set<() => void>()
  private readonly linkListeners = new Set<() => void>()
  /** Tokens Anywhere's link opened DSH before the plugin listened; its first listener takes it. */
  private linkWaiting = false

  constructor(private readonly connection: Connection) {
    connection.on('message', this.receive)
  }

  private post(message: object): void {
    if (this.disposed || !this.connection.connected || this.connection.send === undefined) return
    this.connection.send(message, () => {})
  }

  /** Show an attempt's authorize page; its navigation to `callback` is handed back to the Host's listener. */
  openLogin(url: string, callback: string): void {
    this.post({ type: 'anywhere-login', action: 'open', url, callback })
  }

  /** Close the sign-in window; `focus` brings the application forward. */
  closeLogin(focus: boolean): void {
    this.post({ type: 'anywhere-login', action: 'close', focus })
  }

  /** Show one of the files the account writes (the active Profile's configuration, or the credentials document) in the file manager. */
  revealFile(file: 'profile-config' | 'credentials'): void {
    this.post({ type: 'anywhere-reveal', file })
  }

  /** The user closed the sign-in window before the attempt ended. */
  onLoginClosed(listener: () => void): () => void {
    this.closedListeners.add(listener)
    return () => { this.closedListeners.delete(listener) }
  }

  /** Tokens Anywhere's link opened DSH; one that came while nobody listened goes to the first listener. */
  onLinkOpened(listener: () => void): () => void {
    this.linkListeners.add(listener)
    if (this.linkWaiting) {
      this.linkWaiting = false
      queueMicrotask(listener)
    }
    return () => { this.linkListeners.delete(listener) }
  }

  private receive = (message: unknown): void => {
    if (typeof message !== 'object' || message === null || !('type' in message)) return
    if (message.type === 'anywhere-login-closed') {
      for (const listener of [...this.closedListeners]) listener()
      return
    }
    if (message.type === 'anywhere-login-requested') {
      if (this.linkListeners.size === 0) this.linkWaiting = true
      else for (const listener of [...this.linkListeners]) listener()
    }
  }

  dispose(): void {
    this.disposed = true
    this.connection.off('message', this.receive)
    this.closedListeners.clear()
    this.linkListeners.clear()
  }
}

interface CleanupCoordination {
  active: number
  readonly handledIds: Set<string>
}

interface PluginOperationEvent {
  readonly id?: unknown
  readonly phase?: unknown
  readonly reason?: unknown
  readonly target?: unknown
  readonly application?: unknown
}

interface PluginUpdateStateEvent {
  readonly step?: unknown
}

interface PluginCommandEvent {
  readonly id?: unknown
  readonly phase?: unknown
  readonly action?: unknown
  readonly target?: unknown
  readonly exitCode?: unknown
}

interface EventBus {
  on(name: string, listener: (...args: unknown[]) => void): () => void
  get(name: string): unknown
}

function coordinationOf(root: object): CleanupCoordination {
  const host = root as Record<symbol, CleanupCoordination | undefined>
  let state = host[CLEANUP_COORDINATION_KEY]
  if (state === undefined) {
    state = { active: 0, handledIds: new Set() }
    host[CLEANUP_COORDINATION_KEY] = state
  }
  return state
}

function recordHandled(state: CleanupCoordination, id: string): boolean {
  if (state.handledIds.has(id)) return false
  state.handledIds.add(id)
  if (state.handledIds.size > MAX_HANDLED_IDS) {
    const oldest = state.handledIds.values().next().value
    if (oldest !== undefined) state.handledIds.delete(oldest)
  }
  return true
}

function isAnywhereRoute(id: string, route: { readonly apiKeyEnv?: unknown } | undefined): boolean {
  if (KNOWN_ANYWHERE_ROUTE_IDS.has(id)) return true
  return id.startsWith('tokens-anywhere-') && route?.apiKeyEnv === ANYWHERE_API_KEY_REF
}

function isConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'SETTINGS_CONFLICT'
}

/**
 * Remove Tokens Anywhere's `llm-pi-ai` provider routes and local credentials from the active Profile.
 * Idempotent: leaves unrelated providers intact and does nothing when routes are already absent.
 */
export async function clearTokensAnywhereProfileState(
  settings: Pick<SettingsForms, 'describe' | 'mutate'> | undefined,
  credentials: Pick<CredentialProvider, 'unset' | 'deleteRecord'> | undefined,
): Promise<boolean> {
  let removedRoutes = false
  if (settings !== undefined) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const entry = settings.describe({ redactSecrets: true }).find(item => item.ns === PI_AI_ENTRY)
      const providers = ((entry?.user ?? entry?.value) as { providers?: Record<string, { readonly apiKeyEnv?: unknown } | null> } | undefined)?.providers ?? {}
      const ops: SettingsPathOp[] = Object.entries(providers).flatMap(([id, route]): SettingsPathOp[] =>
        route !== undefined && route !== null && isAnywhereRoute(id, route) ? [{ op: 'unset', path: ['providers', id] }] : [])
      if (ops.length === 0) break
      try {
        await settings.mutate(PI_AI_ENTRY, ops)
        removedRoutes = true
        break
      } catch (error) {
        if (!isConflict(error) || attempt === 2) throw error
      }
    }
  }
  if (credentials !== undefined) {
    await credentials.deleteRecord(MODELS_RECORD)
    await credentials.unset(credentialRef(ANYWHERE_API_KEY_REF))
    await credentials.deleteRecord(ACCOUNT_RECORD)
  }
  return removedRoutes
}

function rootContextOf(ctx: Context): Context {
  const symbolRoot = (ctx as unknown as Record<symbol, Context | undefined>)[CORDIS_ROOT_SYMBOL]
  if (symbolRoot !== undefined) return symbolRoot
  return (ctx as unknown as { root: Context }).root
}

/**
 * Fallback uninstall cleanup owned by the Desktop Host so removing `@agents-anywhere/dsh-tokens-anywhere` clears its
 * `llm-pi-ai` routes and local credentials even when the plugin was already disabled or removed via `dshmarket`.
 */
export function installTokensAnywhereUninstallCleanup(
  ctx: Context,
  options: { readonly updateGraceMs?: number } = {},
): void {
  const root = rootContextOf(ctx)
  const state = coordinationOf(root)
  const updateGraceMs = options.updateGraceMs ?? UNINSTALL_UPDATE_GRACE_MS
  const bus = ctx as unknown as EventBus
  const rootBus = root as unknown as EventBus
  const pending = new Map<string, NodeJS.Timeout>()

  const cancelAll = (): void => {
    for (const timer of pending.values()) clearTimeout(timer)
    pending.clear()
  }

  const scheduleCleanup = (key: string): void => {
    if (pending.has(key) || state.handledIds.has(key)) return
    const timer = setTimeout(() => {
      pending.delete(key)
      if (state.active > 0 || !recordHandled(state, key)) return
      const settings = rootBus.get('settings') as Pick<SettingsForms, 'describe' | 'mutate'> | undefined
      const credentials = rootBus.get('credentials') as Pick<CredentialProvider, 'unset' | 'deleteRecord'> | undefined
      void clearTokensAnywhereProfileState(settings, credentials).catch((error: unknown) => {
        console.error('[desktop-tokens-anywhere] Failed to clean up model routes after uninstall', error)
      })
    }, updateGraceMs)
    timer.unref()
    pending.set(key, timer)
  }

  bus.on('plugin-manager/operation', (raw) => {
    const event = raw as PluginOperationEvent | undefined
    if (event === undefined) return
    if (event.phase === 'started' && event.reason === 'install' && (event.target === TOKENS_ANYWHERE_PACKAGE || event.target === null)) {
      cancelAll()
      return
    }
    if (event.phase === 'settled' && event.reason === 'remove' && event.target === TOKENS_ANYWHERE_PACKAGE
      && (event.application === 'applied' || event.application === 'restart-required') && typeof event.id === 'string') {
      scheduleCleanup(event.id)
    }
  })

  bus.on('plugin-manager/update-state', (raw) => {
    const progress = raw as PluginUpdateStateEvent | undefined
    if (progress?.step === 'installing') cancelAll()
  })

  bus.on('desktop/plugin-command', (raw) => {
    const command = raw as PluginCommandEvent | undefined
    if (command === undefined) return
    if (command.phase === 'started' && (command.action === 'add' || command.action === 'install') && command.target === TOKENS_ANYWHERE_PACKAGE) {
      cancelAll()
      return
    }
    if (command.phase === 'settled' && command.action === 'remove' && command.target === TOKENS_ANYWHERE_PACKAGE
      && command.exitCode === 0 && typeof command.id === 'string') {
      scheduleCleanup(`command:${command.id}`)
    }
  })

  ctx.effect(() => cancelAll, 'Next Tokens Anywhere uninstall cleanup')
}

interface OnboardingPluginManager {
  listBundles(): Promise<readonly {
    readonly name: string
    readonly installed: boolean
    readonly enabled: boolean
    readonly installTarget?: { readonly spec: string; readonly version: string }
  }[]>
  installBundle(spec: string, options?: { readonly enabled?: boolean; readonly saveExact?: boolean }): Promise<unknown>
  setBundleEnabled(name: string, enabled: boolean): Promise<unknown>
}

/**
 * When the user enabled Tokens Anywhere during initial onboarding while it was not yet installed,
 * install and enable it through the official pluginManager once the Host is ready.
 */
export function installTokensAnywhereOnboardingAutoInstall(ctx: Context): void {
  ctx.inject(['pluginManager', 'profileContext'], (inner) => {
    const profileDir = inner.profileContext?.dir
    if (typeof profileDir !== 'string' || !consumePendingTokensAnywhereInstall(profileDir)) return
    let disposed = false
    inner.effect(() => () => { disposed = true }, 'Next Tokens Anywhere onboarding auto-install')
    const manager = (inner as unknown as { pluginManager: OnboardingPluginManager }).pluginManager
    void (async () => {
      try {
        const bundles = await manager.listBundles()
        if (disposed) return
        const entry = bundles.find(item => item.name === TOKENS_ANYWHERE_PACKAGE)
        if (!entry) return
        if (entry.installed) {
          if (!entry.enabled) await manager.setBundleEnabled(TOKENS_ANYWHERE_PACKAGE, true)
          return
        }
        const spec = entry.installTarget?.spec
        if (!spec) return
        await manager.installBundle(spec, {
          enabled: true,
          ...(spec.startsWith('link:') ? {} : { saveExact: true }),
        })
      } catch (error) {
        console.error('[desktop-tokens-anywhere] Failed to install Tokens Anywhere after onboarding', error)
      }
    })()
  })
}

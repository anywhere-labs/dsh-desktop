/**
 * Removes Tokens Anywhere's Profile model routes and local credentials once the plugin bundle is genuinely uninstalled.
 *
 * `pluginManager.removeBundle` unloads this plugin while holding the Profile file lock before running `pnpm remove`, so
 * mutating `llm-pi-ai` settings during `phase: 'started'` would deadlock against `configEditor.edit` (which acquires
 * `hmr.runExclusive` before the same file lock). Instead, seeing `phase: 'started'` for our package arms a bounded
 * one-shot watcher on the root context that waits for `phase: 'settled'` and a brief grace window so `updateBundle`
 * (which removes then immediately starts installing the replacement version) leaves the routes and sign-in intact.
 */
import type { Context } from '@deepseek-ai/cordis'
import { credentialKey, credentialRef, type CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { SettingsForms, SettingsPathOp } from '@deepseek-ai/dsh-settings'
import { ANYWHERE_API_KEY_REF, isAnywhereRoute, type PiAiRoute } from '../account.ts'
import { PI_AI_ENTRY } from './models.ts'

export const TOKENS_ANYWHERE_PACKAGE = '@agents-anywhere/dsh-tokens-anywhere'
const ACCOUNT_RECORD = credentialKey('tokens-anywhere', 'account')
const MODELS_RECORD = credentialKey('tokens-anywhere', 'models')
/** Cordis 4.2 stores the root context under `Symbol.for('cordis.root')`; 4.1 exposes `ctx.root` without `Context.root`. */
const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')

/** Delay after `removeBundle` settles before cleaning up, long enough for `updateBundle` to announce `install`. */
export const UNINSTALL_UPDATE_GRACE_MS = 150
/** Safety cap on a pending post-remove watcher on the root context so an aborted host run can never leak listeners. */
const WATCH_TIMEOUT_MS = 5 * 60_000
/** Maximum number of settled remove operation ids remembered on the root context for deduplication. */
const MAX_HANDLED_IDS = 32
/** Shared with Desktop Host's fallback cleanup so both layers coordinate active state and never clean up twice. */
const CLEANUP_COORDINATION_KEY = Symbol.for('dsh-tokens-anywhere.uninstall-cleanup')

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

interface EventBus {
  on(name: string, listener: (...args: unknown[]) => void): () => void
  effect(callback: () => () => void, label?: string): () => void
  get(name: string): unknown
}

interface CleanupCoordination {
  active: number
  readonly handledIds: Set<string>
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

function isConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'SETTINGS_CONFLICT'
}

/**
 * Remove all `tokens-anywhere*` model routes from `llm-pi-ai` and forget the plugin's local key, account and route
 * management records in `.credentials.yaml`. Idempotent: safe to call when routes or credentials are already absent.
 */
export async function clearTokensAnywhereState(
  settings: Pick<SettingsForms, 'describe' | 'mutate'> | undefined,
  credentials: Pick<CredentialProvider, 'unset' | 'deleteRecord'> | undefined,
): Promise<boolean> {
  let removedRoutes = false
  if (settings !== undefined) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const entry = settings.describe({ redactSecrets: true }).find(item => item.ns === PI_AI_ENTRY)
      const providers = ((entry?.user ?? entry?.value) as { providers?: Record<string, Partial<PiAiRoute>> } | undefined)?.providers ?? {}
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

export interface UninstallCleanupOptions {
  /** Override the post-remove grace window used to detect `updateBundle` (tests). */
  readonly updateGraceMs?: number
  /** Override the maximum watcher lifetime on the root context (tests). */
  readonly watchTimeoutMs?: number
}

function rootContextOf(ctx: Context): Context {
  const symbolRoot = (ctx as unknown as Record<symbol, Context | undefined>)[CORDIS_ROOT_SYMBOL]
  if (symbolRoot !== undefined) return symbolRoot
  return (ctx as unknown as { root: Context }).root
}

/**
 * Watch for this plugin's bundle removal and remove its `llm-pi-ai` routes and local credentials once `removeBundle`
 * settles without an immediate update reinstall.
 */
export function installUninstallCleanup(ctx: Context, options: UninstallCleanupOptions = {}): void {
  const root = rootContextOf(ctx)
  const state = coordinationOf(root)
  const updateGraceMs = options.updateGraceMs ?? UNINSTALL_UPDATE_GRACE_MS
  const watchTimeoutMs = options.watchTimeoutMs ?? WATCH_TIMEOUT_MS
  const armed = new Set<string>()

  ctx.effect(() => {
    state.active += 1
    return () => { state.active = Math.max(0, state.active - 1) }
  }, 'tokens-anywhere: active instance count')

  const arm = (operationId: string): void => {
    if (armed.has(operationId) || state.handledIds.has(operationId)) return
    armed.add(operationId)
    const bus = root as unknown as EventBus
    let disarmed = false
    let updateSeen = false
    let graceTimer: NodeJS.Timeout | undefined
    let safetyTimer: NodeJS.Timeout | undefined
    let offOp: (() => void) | undefined
    let offUpdate: (() => void) | undefined
    let offRoot: (() => void) | undefined

    const disarm = (): void => {
      if (disarmed) return
      disarmed = true
      armed.delete(operationId)
      clearTimeout(graceTimer)
      clearTimeout(safetyTimer)
      offOp?.()
      offUpdate?.()
      offRoot?.()
    }

    offOp = bus.on('plugin-manager/operation', (raw) => {
      const event = raw as PluginOperationEvent | undefined
      if (event === undefined) return
      if (event.phase === 'started' && event.reason === 'install' && (event.target === TOKENS_ANYWHERE_PACKAGE || event.target === null)) {
        updateSeen = true
        disarm()
        return
      }
      if (event.id !== operationId) return
      if (event.phase === 'unknown') {
        disarm()
        return
      }
      if (event.phase !== 'settled') return
      const removed = event.application === 'applied' || event.application === 'restart-required'
      if (!removed || updateSeen) {
        disarm()
        return
      }
      clearTimeout(graceTimer)
      graceTimer = setTimeout(() => {
        disarm()
        if (state.active > 0 || !recordHandled(state, operationId)) return
        const settings = bus.get('settings') as Pick<SettingsForms, 'describe' | 'mutate'> | undefined
        const credentials = bus.get('credentials') as Pick<CredentialProvider, 'unset' | 'deleteRecord'> | undefined
        void clearTokensAnywhereState(settings, credentials).catch((error: unknown) => {
          console.error('[tokens-anywhere] Failed to clean up model routes after uninstall', error)
        })
      }, updateGraceMs)
      graceTimer.unref()
    })

    offUpdate = bus.on('plugin-manager/update-state', (raw) => {
      const progress = raw as PluginUpdateStateEvent | undefined
      if (progress?.step === 'installing') {
        updateSeen = true
        disarm()
      }
    })

    offRoot = bus.effect(() => disarm, 'tokens-anywhere: post-uninstall cleanup')
    safetyTimer = setTimeout(disarm, watchTimeoutMs)
    safetyTimer.unref()
  }

  const localBus = ctx as unknown as EventBus
  localBus.on('plugin-manager/operation', (raw) => {
    const event = raw as PluginOperationEvent | undefined
    if (event?.phase === 'started' && event.reason === 'remove' && event.target === TOKENS_ANYWHERE_PACKAGE && typeof event.id === 'string') {
      arm(event.id)
    }
  })
}

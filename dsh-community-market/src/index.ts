import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import type {} from '@deepseek-ai/dsh-storage-domain'
import { registerMarketRoutes } from './host/routes.js'
import { DeferredMarketStateStore } from './catalog/state-store.js'
import { createRestrictedHttpClient } from './network/restricted-http.js'
import {
  createMarketPackageVerifier,
  MarketInstallService,
  type MarketPluginManager,
} from './install/service.js'

export const name = 'community-market'
export const inject = ['webServer']

interface DesktopActionsCapability {
  openTerminal?(): void
}

const npmRegistryHttp = createRestrictedHttpClient({
  // This is a compiled-in official registry hostname, never provider input.
  syntheticProxyHostnames: ['registry.npmjs.org'],
})

export function apply(ctx: Context): void {
  // Market's routes hold this for their whole lifetime. It starts session-only
  // and swaps itself onto durable storage if and when a storage domain appears,
  // so market browses, adds and selects sources with or without one — without
  // durable storage those choices simply do not survive a restart.
  const state = new DeferredMarketStateStore(message => ctx.logger.warn(message))
  let installService: MarketInstallService | undefined
  let desktopActions: DesktopActionsCapability | undefined
  const installProvider = { get: () => installService }
  // Resolve per request: a bundle enabled mid-session loads on a branch where the boot-time inject
  // capture may never fire, even though the shell already provided the actions.
  const desktopActionsProvider = { get: () => {
    try {
      return ctx.get('desktopActions') as DesktopActionsCapability | undefined ?? desktopActions
    } catch {
      return desktopActions
    }
  } }
  ctx.effect(
    () => registerMarketRoutes(ctx, state, installProvider, desktopActionsProvider),
    'community-market: routes',
  )
  // Durable state is optional, so the storage domain is soft-injected like every
  // other optional peer. The domain handle belongs to this effect: the facility
  // only sweeps handles nobody closed.
  ctx.inject(['storageDomain'], (storageCtx) => {
    storageCtx.effect(async () => {
      let close: (() => Promise<void>) | undefined
      try {
        // `@deepseek-ai/dsh-storage-domain` is an optional peer dependency, so
        // the only module that imports it is loaded on demand: a market
        // installed without it must still start.
        const { activateMarketDurableState } = await import('./catalog/domain.js')
        close = await activateMarketDurableState(storageCtx, state)
      } catch (cause) {
        ctx.logger.warn(`dsh-community-market: durable storage is unavailable; market state is session-only: ${
          cause instanceof Error ? cause.message : String(cause)
        }`)
      }
      return () => close?.()
    }, 'community-market: durable state')
  })
  ctx.inject(['desktopActions'], (desktopCtx) => {
    // Assign directly: an effect cleanup here runs when the inject scope is replaced during boot settling,
    // which would drop the actions the shell already provided.
    desktopActions = desktopCtx.get('desktopActions') as DesktopActionsCapability
  })
  // Browsing remains portable. Package operations appear whenever the official
  // plugin manager and the profile it manages are live: the Market only verifies
  // catalog identity and delegates every install, enable, disable, update and
  // removal. Updates need the version operations DSH 0.2.2 added to the manager.
  ctx.inject(['pluginManager', 'profileContext'], (managedCtx) => {
    const manager: MarketPluginManager | undefined = managedCtx.get('pluginManager')
    const profile = managedCtx.get('profileContext')
    if (manager === undefined || profile === undefined) return
    managedCtx.effect(() => {
      const service = new MarketInstallService(
        () => ({ name: profile.name, dir: profile.dir }),
        manager,
        createMarketPackageVerifier(npmRegistryHttp),
        {
          logFailure: message => ctx.logger.error(message),
        },
      )
      installService = service
      return () => {
        if (installService === service) installService = undefined
        service.dispose()
      }
    }, 'community-market: official plugin manager operations')
  })
}

export { marketRoutes } from './host/routes.js'
export { BUILT_IN_PROVIDERS, DefaultCatalogService } from './catalog/service.js'
export { dsh1024StoreAdapter } from './adapters/dsh-1024store.js'
export { dshfindAdapter } from './adapters/dshfind.js'
export type * from './api-types.js'
export * from './contracts/index.js'

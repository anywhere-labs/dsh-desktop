/**
 * Upstream APIs that differ between the DSH releases Next and Beta follow. While Beta tracks a
 * newer upstream prerelease than Next, this file is a declared difference between the variants
 * (scripts/verify-desktop-variants.mjs); callers import these names from here so that the rest
 * of the source stays mirrored.
 */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { StartupError } from '@deepseek-ai/dsh-app-boot'
import { scopeChainOf, scopeOf } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { IndexInjection, WebResource, WebResourceRoute, WebRoute } from '@deepseek-ai/dsh-host-webserver'

export { ON_DEMAND_BUNDLES, OPTIONAL_BUNDLES, PROFILE_TEMPLATES } from '@deepseek-ai/dsh-official-bundles'

/** The application root context, shared by every child context. */
export function rootContext(ctx: Context): Context {
  return ctx[Context.root]
}

/**
 * Render the plugin states and missing-service observations a failed startup recorded before
 * disposal, as upstream Desktop's fatal diagnostic does from dsh 0.2.2.
 * @param error - startup audit failure.
 * @returns the composition section, or a notice when capturing the composition failed.
 */
export function startupCompositionDiagnostic(error: StartupError): string[] {
  if (error.composition === undefined) return ['Startup composition diagnostic unavailable.']
  const { plugins, services, omittedPlugins, omittedServices } = error.composition
  const sources = [...new Set(plugins.map(plugin => plugin.source))]
  return ['--- startup composition ---',
    'Provider lists contain observed registrations only; an empty list means the provider is unknown.',
    'Source identifies the Loader tree, not necessarily the overriding patch.',
    `Omitted plugin rows: ${String(omittedPlugins)}; omitted missing-service observations: ${String(omittedServices)}.`,
    '--- missing services ---', ...services.map(service => JSON.stringify(service)),
    '--- plugin sources (sourceIndex) ---', ...sources.map((source, index) => JSON.stringify({ index, source })),
    '--- plugins (inactive first) ---', ...plugins.map(({ source, ...plugin }) => JSON.stringify({ ...plugin, sourceIndex: sources.indexOf(source) }))]
}

// Plugin operation history for failure reports, built on the `plugin-manager/operation` event of dsh
// 0.2.2: the Host announces its run and sends records, and the shell journals them and appends recent
// ones to saved reports. The modules live below src/upstream-family/.
export { hostOperationDiagnostics, recordPluginCommands } from './upstream-family/operation-diagnostics.ts'
export { createOperationHistory } from './upstream-family/desktop-operation-history.ts'
export { isOperationEvidence } from './upstream-family/operation-record.ts'

// The official Computer Use bundle of dsh 0.2.2 beside Computer Use (Next): the Agents it serves and the per-Agent
// `/computer-use` that leaves them. The release installs the bundle on demand into the Profile. The module lives below
// src/upstream-family/.
export { officialComputerUse } from './upstream-family/official-computer-use.ts'

// The official context menus of dsh 0.2.2 save originals and copy cross-origin images through the native file actions.
// The module lives below src/upstream-family/.
export { installFileActions } from './upstream-family/file-actions.ts'

// The official images of dsh 0.2.2 drag out as files through the native file drag: the shell copies the bytes or borrows a
// Session's workspace original that the Host authorizes, then starts the operating-system drag. The modules live below
// src/upstream-family/.
export { installDesktopFileDrag } from './upstream-family/file-drag.ts'
export { createFileDragAuthorization } from './upstream-family/file-drag-authorization.ts'
export { installHostFileDragResources } from './upstream-family/file-drag-resource.ts'

// The LiveShare bundle of dsh 0.2.2 signs its owner in through a Relay popup the page opens itself. The Desktop window
// opens that one popup, keeps it on web pages, and addresses the Relay's code to the Desktop document. The module lives
// below src/upstream-family/.
export { liveshareOwnerLogin } from './upstream-family/liveshare-owner-login.ts'

/**
 * Collect the Web boot injections for the Desktop window.
 * @param ctx - booted Host context with the Web server and connection services.
 * @returns the injection table rendered into the window document for its browser Peer.
 */
export function webIndexInjections(ctx: Context): IndexInjection[] {
  return ctx.webServer.collectIndexInjections(ctx.connection.browserPeer)
}

/**
 * The authenticated Web entry URL for the Desktop window.
 * dsh 0.3 publishes it through the `webserver/entry-url` contribution instead of a
 * connection method: emitting the event synchronously collects the Token entry.
 * @param ctx - booted Host context with the Web server service.
 * @returns the `dsh web` entry URL, or the clean loopback origin when no entry is published.
 */
export function authenticatedEntryUrl(ctx: Context): string {
  const baseUrl = `http://127.0.0.1:${ctx.webServer.port}`
  const entries: { label: string; url: string; open: boolean }[] = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries)
  return entries.find(entry => entry.label === 'dsh web')?.url ?? entries[0]?.url ?? baseUrl
}

/**
 * Names of the tools visible at the Host root.
 * dsh 0.3 exposes tool definitions through `tools.getAll()` instead of `tools.schemas()`.
 * @param ctx - booted Host context with the tools service.
 * @returns the visible tool names at the root scope.
 */
export function globalToolNames(ctx: Context): string[] {
  const tools = ctx.get('tools') as { names(): { known: Iterable<string> } } | undefined
  return [...tools?.names().known ?? []]
}

/**
 * Whether an Agent was created inside the scope of another Agent.
 * dsh 0.3 drops the registry ownership test; ownership is the initiator scope chain.
 * @param ctx - booted Host context.
 * @param owner - the putative owning Agent.
 * @param candidate - the Agent being tested.
 * @returns whether the candidate's scope chain contains the owner's scope.
 */
export function agentIsOwnedBy(ctx: Context, owner: Agent, candidate: Agent): boolean {
  void ctx
  const ownerScope = scopeOf(owner.ctx)
  return ownerScope !== undefined && scopeChainOf(scopeOf(candidate.ctx)).includes(ownerScope)
}

/** A Fetch responder: the Peer is absent for an HTTP request and present for an in-process read. */
export type WebResourceResponder = WebResource
/** A named route as the Web server accepts it: a response handler or a Fetch resource. */
export type WebRegistration = WebRoute | WebResourceRoute
/** The fallback seat as the Web server accepts it: a response handler or a Fetch resource. */
export type WebFallback = WebRoute['handler'] | Pick<WebResourceRoute, 'resource'>

/** Desktop policy applied around whichever responder a registration carries. */
export interface ResponderWrappers {
  handler(inner: WebRoute['handler']): WebRoute['handler']
  resource(inner: WebResourceResponder): WebResourceResponder
}

/**
 * Wrap a named route's responder, keeping its kind and path.
 * @param route - the registration a plugin submitted.
 * @param wrap - Desktop policy for handlers and resources.
 * @returns the registration with its wrapped responder.
 */
export function wrapRegistration(route: WebRegistration, wrap: ResponderWrappers): WebRegistration {
  return 'resource' in route ? { ...route, resource: wrap.resource(route.resource) } : { ...route, handler: wrap.handler(route.handler) }
}

/**
 * Wrap the fallback seat's responder.
 * @param fallback - the fallback a plugin submitted.
 * @param wrap - Desktop policy for handlers and resources.
 * @returns the fallback with its wrapped responder.
 */
export function wrapFallback(fallback: WebFallback, wrap: ResponderWrappers): WebFallback {
  return typeof fallback === 'function' ? wrap.handler(fallback) : { resource: wrap.resource(fallback.resource) }
}

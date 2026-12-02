/**
 * DSH plugin entry: serves ACP and native AAP v0.1 for this DeepSeek Harness on
 * a local RPC endpoint (and optional loopback WebSocket / HTTP+SSE endpoints).
 * Clients reach it through the bundled stdio launcher or the local client API.
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-workspace'
import z from '@deepseek-ai/schemastery'
import { AcpBridge } from './bridge.js'
import { fromCordis } from './host/log.js'
import { installManagement } from './management.js'
import { defaultHome } from './paths.js'

export const name = 'agents-anywhere-agent-bridge'
/** Sessions are created, prompted and followed through DSH's own Session Controller. */
export const inject = ['sessionController', 'workspaceRegistry']

export interface Config {
  /** Where endpoint records and the launcher are written; defaults to `~/.agents-anywhere/dsh-acp`. */
  home?: string
  /** Whether to expose loopback-only local AAP WebSocket & HTTP+SSE endpoints on 127.0.0.1 (default: false). */
  aapLocalHttp?: boolean
  /** Loopback port for local AAP WebSocket & HTTP+SSE endpoints (`0` = automatic ephemeral port). */
  aapLocalPort?: number
}

export const Config: z<Config> = z.object({
  home: z.string().description('ACP/AAP 端点记录和启动脚本所在目录，留空使用 ~/.agents-anywhere/dsh-acp'),
  aapLocalHttp: z.boolean().default(false).description('开启本机 AAP WebSocket 与 HTTP+SSE 传输（默认关闭；开启后仅监听 127.0.0.1 并校验本机令牌与 Host/Origin 头）'),
  aapLocalPort: z.number().min(0).max(65535).step(1).default(0).description('本机 AAP WebSocket / HTTP+SSE 监听端口（0 为随机端口）'),
})

function envLocalHttpEnabled(): boolean {
  const value = process.env.DSH_AGENT_BRIDGE_AAP_HTTP?.trim().toLowerCase()
  return value === '1' || value === 'true'
}

function envLocalHttpPort(): number | undefined {
  const raw = process.env.DSH_AGENT_BRIDGE_AAP_PORT?.trim()
  if (!raw) return undefined
  const parsed = Number(raw)
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535 ? parsed : undefined
}

/**
 * Whether the plugin unloads on its own while DSH runs on: disabled, removed, uninstalled or reloaded.
 * When DSH stops, a scope around the plugin unloads first: an enclosing fiber has lost its id, or (the root,
 * which restarts rather than going away) has left the state it is in while plugins run.
 * @param active - the root fiber's state while the plugin started; Cordis keeps its values in a const enum.
 */
function unloadedAlone(ctx: Context, active: Context['fiber']['state']): boolean {
  for (let fiber = ctx.fiber; ;) {
    const parent = fiber.parent.fiber
    if (parent === fiber) return true
    if (parent.uid === null || parent.state !== active) return false
    fiber = parent
  }
}

/**
 * The root Context. Cordis in dsh 0.2.3 keys it by the global `cordis.root` symbol; the 0.2.2 releases expose `ctx.root`.
 * @param ctx - the plugin's Context.
 * @returns the root Context of the running DSH.
 */
function rootOf(ctx: Context): Context {
  const root = Reflect.get(ctx, Symbol.for('cordis.root')) as Context | undefined
  return root ?? (ctx as Context & { readonly root: Context }).root
}

export function apply(ctx: Context, config: Config): void {
  const log = fromCordis(ctx.logger)
  const home = config.home || defaultHome()
  const aapLocalHttp = Boolean(config.aapLocalHttp) || envLocalHttpEnabled()
  const aapLocalPort = config.aapLocalPort && config.aapLocalPort > 0
    ? config.aapLocalPort
    : (envLocalHttpPort() ?? config.aapLocalPort ?? 0)
  const bridge = new AcpBridge(ctx, { home, aapLocalHttp, aapLocalPort }, log)
  const active = rootOf(ctx).fiber.state
  const started = bridge.start().catch(error => log.error('agent-bridge: ACP endpoint failed to start', error))
  installManagement(ctx, bridge, home, started)
  ctx.effect(() => {
    return async () => {
      // Read before anything is awaited: the enclosing scopes are what tells the two apart.
      const alone = unloadedAlone(ctx, active)
      await started
      await bridge.close()
      // A DSH that stops keeps the launcher, to be started again by the next editor.
      if (alone) await bridge.withdrawLauncher().catch(error => log.warn('agent-bridge: could not withdraw the launcher', error))
    }
  }, 'agents-anywhere-agent-bridge')
}

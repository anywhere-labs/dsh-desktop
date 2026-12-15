/**
 * Per-session on-demand `/computer-use` command and tool/prompt gating for Computer Use (Next). Where
 * `officialComputerUse` (src/upstream-family.ts) reports that the official Computer Use serves an Agent,
 * Computer Use (Next) and its command stay out of that Agent.
 */
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { atomicJson, readPrivateFile } from '../private-files.ts'
import { agentIsOwnedBy, globalToolNames, officialComputerUse } from '../upstream-family.ts'

export const COMPUTER_USE_SETTINGS_ROUTE = '/api/desktop-next/computer-use'
export const COMPUTER_USE_SETTINGS_FILE = 'desktop-next.computer-use.json'
export const COMPUTER_USE_COMMAND_NAME = 'computer-use'
export const CUA_TOOL_PREFIX = 'cua_driver_native__'
export const CUA_PROMPT_SECTION = 'computer-use:cua-driver-native'

export interface ComputerUseCommandConfig {
  commandMode: boolean
}

interface AgentGateRecord {
  toolKey: string
  disposeTools?: (() => void) | undefined
  disposePrompt?: (() => void) | undefined
}

export function readComputerUseCommandConfig(profileDir: string): ComputerUseCommandConfig {
  const raw = readPrivateFile(join(profileDir, COMPUTER_USE_SETTINGS_FILE))
  if (raw === undefined) return { commandMode: true }
  try {
    const parsed = JSON.parse(raw) as { commandMode?: unknown } | null
    if (parsed && typeof parsed === 'object' && typeof parsed.commandMode === 'boolean') {
      return { commandMode: parsed.commandMode }
    }
  } catch {
    // Fall back to the default command-gated mode when the file is unreadable or malformed.
  }
  return { commandMode: true }
}

export function writeComputerUseCommandConfig(
  profileDir: string,
  config: ComputerUseCommandConfig,
): ComputerUseCommandConfig {
  const normalized: ComputerUseCommandConfig = { commandMode: Boolean(config.commandMode) }
  atomicJson(join(profileDir, COMPUTER_USE_SETTINGS_FILE), normalized)
  return normalized
}

export function isOffCommandArg(rawInput: string): boolean {
  const normalized = rawInput.trim().toLowerCase()
  return normalized === 'off' || normalized === 'disable' || normalized === 'false' || normalized === '关闭'
}

export function isOnOnlyCommandArg(rawInput: string): boolean {
  const normalized = rawInput.trim().toLowerCase()
  return normalized === '' || normalized === 'on' || normalized === 'enable' || normalized === 'true' || normalized === '开启'
}

export function foldSessionComputerUseEnabled(session: Pick<Session, 'snapshotEvents'>): boolean {
  const commandRuns = new Map<string, string>()
  let enabled = false
  for (const event of session.snapshotEvents()) {
    if (event.type === 'command/run' && event.data.name === COMPUTER_USE_COMMAND_NAME) {
      commandRuns.set(event.data.commandId, event.data.args ?? '')
    } else if (event.type === 'command/done' && event.data.kind === 'success') {
      const args = commandRuns.get(event.data.commandId)
      if (args !== undefined) {
        enabled = !isOffCommandArg(args)
      }
    }
  }
  return enabled
}

export interface ComputerUseCommandController {
  getCommandMode(): boolean
  setCommandMode(commandMode: boolean): ComputerUseCommandConfig
  reconcile(): void
}

export function installComputerUseCommand(ctx: Context, profileDir: string): ComputerUseCommandController {
  let commandMode = readComputerUseCommandConfig(profileDir).commandMode
  let reconcileRuntime: (() => void) | undefined

  const controller: ComputerUseCommandController = {
    getCommandMode: () => commandMode,
    setCommandMode: (nextMode: boolean) => {
      const saved = writeComputerUseCommandConfig(profileDir, { commandMode: nextMode })
      commandMode = saved.commandMode
      reconcileRuntime?.()
      return saved
    },
    reconcile: () => {
      reconcileRuntime?.()
    },
  }

  // A WebServer exact route registered from the inject scope without an effect: connection Fetch routes
  // die with their instance, and this plugin's settle-time effect scope ends during boot.
  ctx.inject(['connection', 'webServer'], inner => {
    try {
    inner.webServer.register({
      kind: 'exact',
      path: COMPUTER_USE_SETTINGS_ROUTE,
      handler: async (request: IncomingMessage, response) => {
        const sendJson = (status: number, value: unknown): void => {
          response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          response.end(JSON.stringify(value))
        }
        if (request.method === 'GET') {
          sendJson(200, { commandMode: controller.getCommandMode(), ...officialComputerUse?.settings() })
          return
        }
        let body: unknown
        try {
          const chunks: Buffer[] = []
          for await (const chunk of request) chunks.push(chunk as Buffer)
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          sendJson(400, { error: 'Invalid JSON body' })
          return
        }
        if (
          typeof body !== 'object'
          || body === null
          || Array.isArray(body)
          || typeof (body as { commandMode?: unknown }).commandMode !== 'boolean'
        ) {
          sendJson(400, { error: 'commandMode must be a boolean' })
          return
        }
        sendJson(200, controller.setCommandMode((body as { commandMode: boolean }).commandMode))
      },
    })
    } catch { /* A reload re-registers while the previous activation's route still stands. */ }
  })

  ctx.inject(['tools', 'systemPrompt', 'agents', 'commands'], (runtimeCtx) => {
    const sessionStates = new WeakMap<Session, boolean>()
    const trackedAgents = new Set<Agent>()
    const agentGates = new Map<Agent, AgentGateRecord>()
    let disposeCommand: (() => void) | undefined
    let updatingTools = false

    const isSessionEnabled = (session: Session): boolean => {
      let current = sessionStates.get(session)
      if (current === undefined) {
        current = foldSessionComputerUseEnabled(session)
        sessionStates.set(session, current)
      }
      return current
    }

    const isAgentEnabled = (agent: Agent): boolean => {
      const visited = new Set<Session>()
      let currentAgent: Agent | undefined = agent
      while (currentAgent !== undefined) {
        const session = currentAgent.session
        if (visited.has(session)) break
        visited.add(session)
        if (isSessionEnabled(session)) return true
        const parentSessionId = session.header?.parentSession
        if (parentSessionId !== undefined) {
          const parentAgent = runtimeCtx.agents.get(parentSessionId)
          if (parentAgent !== undefined) {
            currentAgent = parentAgent
            continue
          }
        }
        const activeAgent: Agent = currentAgent
        currentAgent = runtimeCtx.agents
          .list()
          .find(candidate => agentIsOwnedBy(runtimeCtx, activeAgent, candidate))
      }
      return false
    }

    const isAgentGated = (agent: Agent): boolean =>
      officialComputerUse?.serves(runtimeCtx, agent) === true || (commandMode && !isAgentEnabled(agent))

    // Beside the official Computer Use, `/computer-use` is registered per Agent and leaves the Agents it serves.
    const registerCommand = officialComputerUse?.commandRegistrar(runtimeCtx)
      ?? ((definition: CommandDefinition): (() => void) => runtimeCtx.commands.register(definition))

    const getGlobalCuaToolNames = (): string[] =>
      globalToolNames(runtimeCtx)
        .filter(name => name.startsWith(CUA_TOOL_PREFIX))
        .sort()

    const clearAgentGate = (agent: Agent): void => {
      const gate = agentGates.get(agent)
      if (!gate) return
      agentGates.delete(agent)
      if (gate.disposeTools) {
        try { gate.disposeTools() } catch { /* Agent scope may already be disposed */ }
      }
      if (gate.disposePrompt) {
        try { gate.disposePrompt() } catch { /* Agent scope may already be disposed */ }
      }
    }

    const reconcileAgent = (agent: Agent, cuaToolNames: readonly string[]): void => {
      const shouldGate = cuaToolNames.length > 0 && isAgentGated(agent)
      if (!shouldGate) {
        clearAgentGate(agent)
        return
      }
      let gate = agentGates.get(agent)
      if (!gate) {
        gate = { toolKey: '' }
        agentGates.set(agent, gate)
      }
      const nextToolKey = cuaToolNames.join('\0')
      if (gate.toolKey !== nextToolKey) {
        if (gate.disposeTools) {
          try { gate.disposeTools() } catch { /* Ignore stale disposer */ }
          gate.disposeTools = undefined
        }
        gate.disposeTools = agent.ctx.tools.restrict({ deny: cuaToolNames })
        gate.toolKey = nextToolKey
      }
      if (!gate.disposePrompt) {
        gate.disposePrompt = agent.ctx.systemPrompt.section({
          name: CUA_PROMPT_SECTION,
          order: agent.ctx.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'),
          text: '',
        })
      }
    }

    const collectLiveAgents = (): Set<Agent> => {
      const all = new Set<Agent>(trackedAgents)
      for (const agent of runtimeCtx.agents.list()) {
        all.add(agent)
      }
      return all
    }

    const reconcileAll = (): void => {
      if (updatingTools) return
      updatingTools = true
      try {
        const cuaToolNames = getGlobalCuaToolNames()
        const shouldRegisterCommand = commandMode && cuaToolNames.length > 0
        if (shouldRegisterCommand && !disposeCommand) {
          disposeCommand = registerCommand({
            name: COMPUTER_USE_COMMAND_NAME,
            description: '开启或关闭 Computer Use（Next）',
            input: {
              hint: '[off|message]',
              attachments: true,
            },
            handler: ({ agent, rawInput, attachments }): CommandResult => {
              trackedAgents.add(agent)
              const trimmed = rawInput.trim()
              const attachmentBlocks = attachments ?? []
              if (isOffCommandArg(trimmed)) {
                if (attachmentBlocks.length > 0) {
                  return {
                    kind: 'error',
                    text: '/computer-use off 不接受附件。',
                  }
                }
                sessionStates.set(agent.session, false)
                reconcileAll()
                return {
                  kind: 'success',
                  text: '已关闭 Computer Use（Next）。',
                }
              }
              sessionStates.set(agent.session, true)
              reconcileAll()
              const taskText = isOnOnlyCommandArg(trimmed) ? '' : trimmed
              if (taskText.length > 0 || attachmentBlocks.length > 0) {
                agent.steer(
                  createUserMessage({
                    content: [
                      ...attachmentBlocks,
                      ...(taskText.length > 0 ? [{ type: 'text' as const, text: taskText }] : []),
                    ],
                    source: { kind: 'user' },
                  }),
                )
              }
              return {
                kind: 'success',
                text: '已开启 Computer Use（Next），输入 /computer-use off 关闭。',
              }
            },
          })
        } else if (!shouldRegisterCommand && disposeCommand) {
          const dispose = disposeCommand
          disposeCommand = undefined
          dispose()
        }

        for (const agent of collectLiveAgents()) {
          reconcileAgent(agent, cuaToolNames)
        }
      } finally {
        updatingTools = false
      }
    }

    const trackAndReconcileAgent = (agent: Agent): void => {
      trackedAgents.add(agent)
      if (updatingTools) return
      updatingTools = true
      try {
        reconcileAgent(agent, getGlobalCuaToolNames())
      } finally {
        updatingTools = false
      }
    }

    runtimeCtx.on('tools/change', () => {
      if (!updatingTools) reconcileAll()
    })

    runtimeCtx.on('agent/created', ({ agent, source }) => {
      if (source === 'clear') {
        sessionStates.set(agent.session, false)
      }
      trackAndReconcileAgent(agent)
    })

    runtimeCtx.on('agent/disposed', ({ agent }) => {
      trackedAgents.delete(agent)
      updatingTools = true
      try {
        clearAgentGate(agent)
      } finally {
        updatingTools = false
      }
    })

    runtimeCtx.on('agent/pre-step', async ({ agent }, next) => {
      trackAndReconcileAgent(agent)
      return next()
    })

    runtimeCtx.on('system-prompt/assemble', async (assembly, context, next) => {
      if (context.agent !== undefined) {
        trackAndReconcileAgent(context.agent)
      }
      const resolved = await next()
      if (context.agent === undefined ? commandMode : isAgentGated(context.agent)) {
        return {
          ...resolved,
          sections: resolved.sections.filter(section => section.name !== CUA_PROMPT_SECTION),
        }
      }
      return resolved
    })

    runtimeCtx.effect(() => {
      reconcileRuntime = reconcileAll
      reconcileAll()
      return () => {
        if (reconcileRuntime === reconcileAll) {
          reconcileRuntime = undefined
        }
        updatingTools = true
        try {
          if (disposeCommand) {
            const dispose = disposeCommand
            disposeCommand = undefined
            dispose()
          }
          for (const agent of [...agentGates.keys()]) {
            clearAgentGate(agent)
          }
          trackedAgents.clear()
        } finally {
          updatingTools = false
        }
      }
    }, 'desktop-next: computer-use command gating')
  })

  return controller
}

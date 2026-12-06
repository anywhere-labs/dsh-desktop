/**
 * The DSH services protocol layers (ACP and AAP) use, behind one facade. Optional
 * services are read when needed, so the plugin keeps working while DSH mounts or reloads them.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolCallView, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-workspace'
import type { Log } from './log.js'
import { McpMounts } from './mcp.js'
import type { Choice } from './options.js'
import { imageMediaType, record, type HostCommand, type HostImage } from './types.js'

/** Connection setup gives up on a model lookup after this, so a slow provider does not hold up the connection. */
const MODEL_INFO_MS = 5_000

/** DSH's plan mode service, read structurally: older compositions have none. */
export interface PlanService {
  get(agent: Agent): { active: boolean, pending?: boolean }
  set(agent: Agent, active: boolean): unknown
}

/** DSH's Team mode (`@deepseek-ai/dsh-agent-team`), read structurally: compositions without agent teams have none. */
export interface TeamService {
  /** Whether Team tools and guidance are on for the Agent's subagent tree. */
  isEnabled(agent: Agent): boolean
  /** Save the root Session's choice; subagents and tasks stay. */
  setEnabled(agent: Agent, enabled: boolean, signal?: AbortSignal): Promise<void>
}

/** A DSH failure the protocol client should see with its message. */
export class HostError extends Error {
  constructor(message: string, readonly invalid = false) { super(message); this.name = 'HostError' }
}

/** DSH Remote errors carry a stable code and a human message. */
export function hostMessage(error: unknown): string {
  const value = record(error)
  if (typeof value.message === 'string' && value.message) return value.message
  return String(error)
}

export class DshHost {
  private catalogTask: Promise<ModelCatalog | undefined> | undefined
  private catalogAt = 0
  /** MCP servers clients declared, mounted per Agent and shared by every connection. */
  readonly mcp = new McpMounts()

  constructor(readonly ctx: Context, readonly log: Log) {
    ctx.on('llm/adapters-updated', () => { this.catalogTask = undefined }, { global: true })
  }

  get controller() { return this.ctx.sessionController }
  get workspaces() { return this.ctx.workspaceRegistry }

  get canRename(): boolean { return this.ctx.get('sessionTitle') !== undefined }

  /** Official rename pins a user title; acknowledge only after its durable event has been flushed. */
  async rename(id: string, title: string): Promise<string> {
    const sessions = this.ctx.get('sessions')
    if (!sessions) throw new HostError('DSH session storage is unavailable')
    const accepted = await this.controller.rename({ sessionId: id as SessionId, title })
    const agent = await this.agent(id)
    await sessions.flush(agent.session)
    return accepted.title
  }

  /** The model DSH gives a session that has not chosen one. */
  defaultModel(): ModelSelection | undefined {
    try { return this.ctx.get('agentDefaultModel')?.currentSelection() } catch { return undefined }
  }

  /**
   * What the model declares about image input, which DSH checks when a message
   * with images arrives; undefined when it declares nothing or the lookup fails.
   */
  async imageInput(route: { provider: string, model: string }, signal?: AbortSignal): Promise<{ name: string, accepted: boolean } | undefined> {
    const llm = this.ctx.get('llm')
    if (!llm) return undefined
    try {
      const info = await llm.resolveModelInfo(route.provider, route.model, signal)
      return info.inputModalities ? { name: info.name, accepted: info.inputModalities.includes('image') } : undefined
    } catch (error) {
      this.log.debug('agent-bridge: model information unavailable', error)
      return undefined
    }
  }

  /**
   * Whether clients are told they may send images, decided as the official
   * dsh-acp does: DSH stores images, and the model new sessions start with
   * declares image input. Whatever DSH cannot tell counts as no.
   */
  async imagesAdvertised(): Promise<boolean> {
    const types = this.ctx.get('attachments')?.imageLimits?.mediaTypes ?? []
    if (!types.some(type => imageMediaType(type))) return false
    const route = this.defaultModel()
    return route !== undefined && (await this.imageInput(route, AbortSignal.timeout(MODEL_INFO_MS)))?.accepted === true
  }

  live(id: string): Agent | undefined {
    return this.ctx.get('agents')?.get(id as SessionId)
  }

  /** Whether the session's Agent finished its turn within `timeoutMs`. */
  async idle(id: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (this.live(id)?.status === 'running') {
      if (Date.now() > deadline) return false
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    return true
  }

  /**
   * Wait for work in the Agent's subagent tree, read structurally like the official dsh-acp
   * does, so compositions without subagents work unchanged.
   * @returns whether work was joined; the caller then checks the Agent again.
   */
  async treeWork(agent: Agent): Promise<boolean> {
    const subagents = (this.ctx as unknown as { get(name: string): unknown }).get('subagents') as
      { waitForTreeWork?(root: Agent): Promise<boolean> } | undefined
    return typeof subagents?.waitForTreeWork === 'function' ? await subagents.waitForTreeWork(agent) : false
  }

  /** The session's Agent, resuming it when DSH has not loaded it yet. */
  async agent(id: string): Promise<Agent> {
    const found = await this.controller.resolveAgent(id as SessionId)
    if ('error' in found) throw new HostError('DSH 暂时无法打开这个会话，请稍后重试。')
    return found.agent
  }

  /** The model catalog, cached for a minute and refreshed when DSH's providers change. */
  async catalog(): Promise<ModelCatalog | undefined> {
    if (!this.catalogTask || Date.now() - this.catalogAt > 60_000) {
      // DSH 0.2.3-alpha.4 moved modelCatalog() from sessionController to modelController.catalog();
      // read structurally so 0.2.2 and 0.2.3 hosts both work.
      const models = (this.ctx as unknown as { get(name: string): unknown }).get('modelController') as
        { catalog?(): Promise<ModelCatalog> } | undefined
      const legacy = this.controller as unknown as { modelCatalog?(): Promise<ModelCatalog> }
      const task = typeof models?.catalog === 'function'
        ? models.catalog()
        : typeof legacy.modelCatalog === 'function'
          ? legacy.modelCatalog()
          : undefined
      // Do not cache when neither service is mounted yet (modelController may start after sessionController).
      if (!task) return undefined
      this.catalogAt = Date.now()
      this.catalogTask = task
      task.then(
        value => { if (value === undefined && this.catalogTask === task) this.catalogTask = undefined },
        () => { if (this.catalogTask === task) this.catalogTask = undefined },
      )
    }
    try { return await this.catalogTask } catch (error) {
      this.log.warn('agent-bridge: model catalog unavailable', error)
      return undefined
    }
  }

  permissionChoices(): Choice[] {
    const presets = this.ctx.get('permissionPresets')
    if (!presets) return []
    return presets.names.map(name => {
      const option = presets.optionOf(name)
      return { id: name, name: option.name, ...(option.description ? { description: option.description } : {}) }
    })
  }

  defaultPermission(): string | undefined { return this.ctx.get('permissionPresets')?.defaultPreset }

  currentPermission(agent: Agent | undefined): string | undefined {
    return agent ? this.ctx.get('permissionPresets')?.current(agent.session) : undefined
  }

  async presetChoices(): Promise<Choice[]> {
    const presets = this.ctx.get('agentPresets')
    if (!presets) return []
    return (await presets.list()).filter(preset => !preset.broken).map(preset => ({
      id: preset.id, name: preset.name ?? preset.id, ...(preset.description ? { description: preset.description } : {}),
    }))
  }

  defaultPreset(): string | undefined { return this.ctx.get('agentPresets')?.defaultId }

  /** The preset a new session starts with: DSH's default, else the first usable preset when none is configured. */
  async initialPreset(): Promise<string | undefined> {
    return this.defaultPreset() ?? (await this.presetChoices().catch(() => []))[0]?.id
  }

  /** Plan mode as the Agent sees it: preset-isolated services come first. */
  planMode(agent: Agent): PlanService | undefined {
    const presets = this.ctx.get('agentPresets') as { serviceFor?(agent: Agent, name: string): unknown } | undefined
    let value: unknown
    try { value = presets?.serviceFor?.(agent, 'planMode') } catch { value = undefined }
    value ??= (this.ctx as unknown as { get(name: string): unknown }).get('planMode')
    const service = record(value)
    return typeof service.get === 'function' && typeof service.set === 'function' ? value as PlanService : undefined
  }

  /** The service behind DSH's 「启用智能体团队协作」 switch, when DSH composes agent teams. */
  agentTeams(): TeamService | undefined {
    const value = (this.ctx as unknown as { get(name: string): unknown }).get('agentTeams')
    const service = record(value)
    return typeof service.isEnabled === 'function' && typeof service.setEnabled === 'function' ? value as TeamService : undefined
  }

  presentCall(agent: Agent | undefined, name: string, args: unknown): ToolCallView | undefined {
    try { return this.ctx.get('tools')?.get(name, agent)?.presentCall?.(args) } catch { return undefined }
  }

  presentResult(agent: Agent | undefined, name: string, args: unknown, result: { content: unknown, isError: boolean, meta?: unknown }): ToolResultView | undefined {
    try { return this.ctx.get('tools')?.get(name, agent)?.presentResult?.(args, result as ToolResult) } catch { return undefined }
  }

  /** Registered commands, then user-invocable skills, for slash menus across protocols. */
  async commands(agent: Agent | undefined, cwd: string): Promise<HostCommand[]> {
    const list: HostCommand[] = []
    const seen = new Set<string>()
    try {
      for (const command of (agent ? this.ctx.get('commands')?.list(agent) : undefined) ?? []) {
        if (seen.has(command.name)) continue
        seen.add(command.name)
        list.push({
          name: command.name,
          description: command.description,
          source: 'command',
          ...(command.input?.hint ? { inputHint: command.input.hint } : {}),
        })
      }
    } catch (error) { this.log.warn('agent-bridge: command catalog unavailable', error) }
    try {
      for (const skill of await this.ctx.get('skills')?.list({ ...(agent ? { scope: agent } : {}), cwd }) ?? []) {
        if (!skill.invocation.userInvocable || seen.has(skill.name)) continue
        seen.add(skill.name)
        list.push({
          name: skill.name,
          description: skill.description || `使用技能 ${skill.name}`,
          source: 'skill',
        })
      }
    } catch (error) { this.log.warn('agent-bridge: skill catalog unavailable', error) }
    return list
  }

  /** One stored image loaded from DSH attachments; undefined when missing or unreadable. */
  async imageData(sessionId: string, block: unknown): Promise<HostImage | undefined> {
    const attachment = record(record(block).attachment)
    if (typeof attachment.attachmentId === 'string' && typeof attachment.mediaType === 'string') {
      try {
        const value = await this.controller.attachment({ sessionId: sessionId as SessionId, attachment: attachment as never })
        return { data: value.data, mediaType: attachment.mediaType }
      } catch (error) { this.log.debug('agent-bridge: image unavailable', error) }
    }
    return undefined
  }

  /** Locate a stored DSH image or file attachment on the host filesystem, when file-backed. */
  resolveAttachmentPath(kind: 'image' | 'file', attachment: Record<string, unknown>): string | undefined {
    const store = this.ctx.get('attachments')
    if (!store) return undefined
    try {
      return kind === 'image'
        ? store.imageHostPath(attachment as never)
        : store.fileHostPath(attachment as never)
    } catch {
      return undefined
    }
  }

  /** Context occupancy for usage updates: DSH's token meter when composed, else the step's own usage. */
  usage(sessionId: string, usage: unknown): { used: number, size: number } | undefined {
    const session = this.ctx.get('sessions')?.get(sessionId as SessionId)
    const size = session?.requestContext()?.contextWindow
    if (!session || !size) return undefined
    const meter = (this.ctx as unknown as { get(name: string): unknown }).get('tokenMeter') as { measure?(session: unknown): { totalTokens?: number } } | undefined
    let used: number | undefined
    try { used = meter?.measure?.(session)?.totalTokens } catch { used = undefined }
    if (used === undefined) {
      const value = record(usage)
      if (typeof value.inputTokens !== 'number' || typeof value.outputTokens !== 'number') return undefined
      used = value.inputTokens + value.outputTokens
    }
    return { used, size }
  }
}

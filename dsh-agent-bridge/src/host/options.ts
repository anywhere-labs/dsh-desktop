/** Protocol-agnostic DSH session option identifiers, model catalog helpers and switch parsing. Pure. */

import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller'
import type { ModelCatalog, ModelCatalogModel, ModelReasoningEffort } from '@deepseek-ai/dsh-api-settings-controller'

// DeepSeek's own routes accept `off` in requests, but conversations with thinking
// disabled give poor results, so DSH's picker offers `off` only as the model's default.
const OFF_HIDDEN_PROVIDERS: ReadonlySet<string> = new Set(['deepseek-account', 'deepseek-official'])

export const OPTION = {
  model: 'model',
  effort: 'reasoning_effort',
  permission: 'permission',
  preset: 'agent_preset',
  plan: 'plan_mode',
  team: 'agent_team',
} as const

/** The effort value that means "the model's own default". */
export const DEFAULT_EFFORT = 'default'

export interface Choice { id: string, name: string, description?: string }

/** An on/off option: a boolean for clients that render them, an `on`/`off` select otherwise. */
export interface Switch { active: boolean, booleanOptions: boolean }

export interface ConfigState {
  catalog?: ModelCatalog | undefined
  model?: ModelSelection | undefined
  permission?: { choices: readonly Choice[], current: string } | undefined
  /** Only before DSH creates the session: the preset composes the Agent. */
  preset?: { choices: readonly Choice[], current: string } | undefined
  plan?: Switch | undefined
  /** DSH's Team mode, the 「启用智能体团队协作」 switch of its model menu. */
  team?: Switch | undefined
}

/**
 * `JSON.stringify([provider, model])`, the value the official dsh-acp sends: model IDs may contain
 * slashes, and clients that know DSH read the same value from either agent.
 */
export function modelValue(selection: Pick<ModelSelection, 'provider' | 'model'>): string {
  return JSON.stringify([selection.provider, selection.model])
}

/** A model value, or the `provider/model` form earlier releases sent (the provider ends at the first slash). */
export function parseModelValue(value: string): Pick<ModelSelection, 'provider' | 'model'> | undefined {
  if (value.startsWith('[')) {
    try {
      const pair: unknown = JSON.parse(value)
      if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && pair[0] && typeof pair[1] === 'string' && pair[1]) {
        return { provider: pair[0], model: pair[1] }
      }
    } catch { /* not a pair */ }
    return undefined
  }
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}

export function findModel(catalog: ModelCatalog | undefined, value: string): { provider: string, entry: ModelCatalogModel } | undefined {
  const parsed = parseModelValue(value)
  if (!parsed) return undefined
  const entry = catalog?.groups.find(group => group.id === parsed.provider)?.models.find(item => item.id === parsed.model)
  return entry ? { provider: parsed.provider, entry } : undefined
}

export function catalogEntry(catalog: ModelCatalog | undefined, selection: ModelSelection | undefined): ModelCatalogModel | undefined {
  if (!selection) return undefined
  return catalog?.groups.find(group => group.id === selection.provider)?.models.find(item => item.id === selection.model)
}

/** Reasoning effort choices offered in pickers for one provider/model route. */
export function visibleReasoningEfforts(
  provider: string | undefined,
  entry: ModelCatalogModel | undefined,
): readonly ModelReasoningEffort[] {
  const reasoning = entry?.reasoning
  if (!reasoning?.efforts.length) return []
  if (!provider || !OFF_HIDDEN_PROVIDERS.has(provider)) return reasoning.efforts
  return reasoning.efforts.filter(effort => effort.id !== 'off' || effort.id === reasoning.defaultEffort)
}

/** The effort to keep when switching to `entry`: the current one if offered, else the model's default. */
export function carriedEffort(entry: ModelCatalogModel, current: string | undefined, provider?: string): string | undefined {
  const efforts = visibleReasoningEfforts(provider, entry)
  if (current && efforts.some(effort => effort.id === current)) return current
  return entry.reasoning?.defaultEffort
}

/** An on/off value from either the boolean or the select form. */
export function switchValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (value === 'on' || value === 'true') return true
  if (value === 'off' || value === 'false') return false
  return undefined
}

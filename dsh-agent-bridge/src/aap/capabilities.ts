/** Dynamic capability calculation for DSH under AAP v0.1. Pure. */

import { cap, type AgentCapabilities, type Session, type SessionCapabilities } from '@anywhere-labs/aap'

export const DSH_AGENT_ID = 'dsh'
export const DSH_AGENT_TITLE = 'DeepSeek Harness'

export interface SessionCapabilityInput {
  status: Session['status']
  canRename: boolean
  hasAttachments: boolean
  modelAcceptsImage: boolean
  hasFileUpload: boolean
}

export function buildAgentCapabilities(ready: boolean): AgentCapabilities {
  return {
    create_session: cap(true, ready, ready ? undefined : 'host_not_ready'),
    get_sessions: cap(true, true),
    watch_sessions: cap(true, true),
    inspect_context: cap(true, true),
  }
}

export function buildSessionCapabilities(input: SessionCapabilityInput): SessionCapabilities {
  const busy = input.status === 'running' || input.status === 'waiting_interaction'
  const imageReason = !input.hasAttachments
    ? 'attachments_unavailable'
    : !input.modelAcceptsImage
      ? 'model_no_vision'
      : undefined

  return {
    send: busy ? cap(true, false, 'turn_running') : cap(true, true),
    steer: busy ? cap(true, true) : cap(true, false, 'no_active_turn'),
    queue: busy ? cap(true, true) : cap(true, false, 'session_idle'),
    interrupt: busy ? cap(true, true) : cap(true, false, 'no_active_turn'),
    rename: cap(input.canRename, input.canRename, input.canRename ? undefined : 'session_title_unavailable'),
    delete: busy ? cap(true, false, 'turn_running') : cap(true, true),
    fork: busy ? cap(true, false, 'turn_running') : cap(true, true),
    rewind: cap(false),
    set_selections: cap(true, true),
    run_command: cap(true, true),
    input_image: cap(input.hasAttachments, input.hasAttachments && input.modelAcceptsImage, imageReason),
    input_audio: cap(false),
    input_file: cap(input.hasFileUpload, input.hasFileUpload, input.hasFileUpload ? undefined : 'file_upload_unavailable'),
  }
}

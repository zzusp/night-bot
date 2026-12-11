import {residentLookupArgs} from '../../../src/channels/router-identity.js'
// This is presentation projection, not an authorization grant. Call only after
// the normal session/generation checks and (for output) unique call/name pairing.
// Memory/Skills bodies keep their independent read boundary. The actual Router
// lookup is a tool-free NativeJob, not a child AgentSession with an openable tab.
const lookupName = 'resident_task_lookup_async'
const lookupMode = name => name + '.background'
const lookupStates = new Set(['pending', 'completed', 'failed', 'timed-out', 'interrupted'])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const router = identity => object(identity) && identity.taskId == null
  && typeof identity.sessionId === 'string' && identity.sessionId.length > 0
  && typeof identity.conversationId === 'string' && identity.conversationId.length > 0
  && Number.isSafeInteger(identity.generation) && identity.generation >= 1
const projected = (toolName, value) => ({toolName, text: JSON.stringify(value, null, 2), redacted: true})

export function specializedToolInput(name, args, identity) {
  const lookup = residentLookupArgs(name,args)
  const background = object(lookup?.background)
  const mode = background ? lookupMode(name) : name === lookupName ? lookupName : undefined
  const input = background ? lookup.background : args
  if (!mode || !router(identity) || !object(input)) return null
  const ids = input.taskIds
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 3
    || ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) return null
  // Count the requested targets, never claim their existence, progress or access.
  return projected(mode, {taskCount: ids.length})
}

export function specializedToolOutput(name, raw, identity, background = false) {
  const mode = (name === 'resident_lookup'||name === 'resident_delegate') && background ? lookupMode(name) : name === lookupName ? lookupName : undefined
  if (!mode || !router(identity) || !object(raw)
    || raw.readOnly !== true || !lookupStates.has(raw.status)) return null
  // A returned pending receipt is not a completed lookup or a completed task.
  // IDs, model summaries, snapshots, private details and errors are not selected.
  return projected(mode, {status: raw.status, readOnly: true})
}

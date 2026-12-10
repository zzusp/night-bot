import {AgentSession} from '@earendil-works/pi-coding-agent'
import {commandBodyDigest} from './pi-skill-command-input.js'
import {isDeepStrictEqual} from 'node:util'

const bindings=new WeakMap()
const fail=code=>Object.assign(new Error(code),{code})

/** Read official context; application source authority is separately bound to
 * exact actor identity and the application's durable admission records. */
function officialBusinessManager(actor){
 if(!(actor?.piSession instanceof AgentSession)||actor.id!==actor.piSession.sessionId)throw fail('BUSINESS_PI_ACTOR_REQUIRED')
 return actor.piSession.sessionManager
}

export function officialBusinessProjection(actor){
 return officialBusinessManager(actor).buildSessionProjection()
}

export function bindBusinessInputAuthority(actor,port){
 officialBusinessManager(actor)
 if(typeof port?.lookupPacket!=='function'||typeof port.isLive!=='function')throw new TypeError('Durable admission lookup and live actor capability required')
 const previous=bindings.get(actor)
 if(previous){if(previous.port!==port)throw fail('BUSINESS_INPUT_AUTHORITY_ALREADY_BOUND');return()=>{}}
 const bound={port,lookupPacket:port.lookupPacket.bind(port),isLive:port.isLive.bind(port),lookupCommandEntry:port.lookupCommandEntry?.bind(port),pending:port.pending?.bind(port)}
 bindings.set(actor,bound)
 return()=>{if(bindings.get(actor)===bound)bindings.delete(actor)}
}

/** Return application facts whose exact original body is in current official
 * context. Summaries, edited bodies and injected/provider metadata prove none.
 * This does not reconstruct or cache a second message/context projection. */
export function visibleBusinessInputs(actor){
 const projection=officialBusinessProjection(actor),bound=bindings.get(actor)
 if(!bound)throw fail('BUSINESS_INPUT_AUTHORITY_REQUIRED')
 if(bound.isLive(actor)!==true)throw fail('BUSINESS_INPUT_ACTOR_NOT_LIVE')
 const result=[]
 for(const {sourceEntry:entry,messages}of projection.entries){
  if(entry.type==='message'&&entry.message.role==='user'){
   const command=bound.lookupCommandEntry?.(entry.id)
   if(command?.then)throw fail('BUSINESS_INPUT_SYNC_LOOKUP_REQUIRED')
   if(command&&command.entryId===entry.id&&command.bodyDigest===commandBodyDigest(entry.message.content)&&messages.length===1&&messages[0].role==='user'&&isDeepStrictEqual(messages[0].content,entry.message.content)){
    const packet=bound.lookupPacket(command.id)
    if(packet&&isDeepStrictEqual(packet,command.packet))result.push({entryId:entry.id,packetId:packet.id,source:structuredClone(packet.source),content:structuredClone(packet.content)})
   }
   continue
  }
  if(entry.type!=='custom_message'||entry.customType!=='night.business-input')continue
  const details=entry.details
  if(!details||typeof details.packetId!=='string'||!details.packetId||Object.keys(details).length!==2||!Object.hasOwn(details,'source'))continue
  const packet=bound.lookupPacket(details.packetId)
  if(packet?.then)throw fail('BUSINESS_INPUT_SYNC_LOOKUP_REQUIRED')
  if(!packet||packet.id!==details.packetId||!isDeepStrictEqual(packet.source,details.source)||!isDeepStrictEqual(packet.content,entry.content))continue
  if(messages.length!==1||messages[0].role!=='custom'||messages[0].customType!=='night.business-input'||!isDeepStrictEqual(messages[0].details,details)||!isDeepStrictEqual(messages[0].content,entry.content))continue
  result.push({entryId:entry.id,packetId:packet.id,source:structuredClone(packet.source),content:structuredClone(packet.content)})
 }
 return result
}

/** Exclude only authenticated application input entries using Pi's public edit
 * operation. Original evidence remains in the tree; no assistant/tool is edited.
 * The caller owns the awaited durability boundary before another request. */
export function retireBusinessInputs(actor,matches){
 if(typeof matches!=='function')throw new TypeError('Business input selector required')
 const selected=visibleBusinessInputs(actor).filter(matches)
 for(const entry of selected)actor.piSession.sessionManager.appendContextEdit(entry.entryId,null)
 return selected.map(entry=>entry.entryId)
}

/** Queued Night business packets are not Pi transcript messages. Read only
 * the exact live factory-bound admission port, never a model-supplied queue. */
export function pendingBusinessInputs(actor){
 officialBusinessManager(actor)
 const bound=bindings.get(actor)
 if(!bound||bound.isLive(actor)!==true)throw fail('BUSINESS_INPUT_ACTOR_NOT_LIVE')
 if(typeof bound.pending!=='function')throw fail('BUSINESS_INPUT_PENDING_AUTHORITY_REQUIRED')
 const ids=bound.pending()
 if(!Array.isArray(ids)||ids.some(id=>typeof id!=='string')||new Set(ids).size!==ids.length)throw fail('BUSINESS_INPUT_PENDING_INVALID')
 return ids.map(id=>{const packet=bound.lookupPacket(id);if(!packet||packet.then||packet.id!==id)throw fail('BUSINESS_INPUT_PENDING_INVALID');return structuredClone(packet)})
}

import {routerCallNotStarted} from '../runtime/router-preexecution-proof.js'
import {isGlobalRouter,residentActionName,residentActionArgs,residentLookupArgs} from './router-identity.js'
import {classifyPiFailure} from '../pi-provider-events.js'

const readOnly=new Set(['tool_search','resident_task_query','resident_task_lookup_context','resident_source_query','resident_source_get','resident_inbox_query','resident_reply_query','resident_lookup','platform_task_query','platform_config_query','platform_schedule_list','communication_guidance_read','resident_self_check_tasks','resident_external_progress_readers','resident_external_progress_query'])
const observationalCall=call=>{
  const lookup=residentLookupArgs(call.name,call.arguments)
  return (readOnly.has(call.name)||lookup)&&lookup?.background===undefined
    &&(lookup?.batch===undefined||Array.isArray(lookup.batch)&&!lookup.batch.some(item=>item?.background!==undefined))
}
const businessInput=entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'

export function createRouterRecoveryProof(){
  let cut,inputs,receipts,active
  return {
    get cut(){return cut},
    async append(delta,yieldToHost){
      if(!cut||delta.offset!==cut.count||delta.cut?.epoch!==cut.epoch){
        inputs=new Map();receipts=new Map();active=undefined
      }
      for(let i=0;i<delta.entries.length;i++){
        const entry=delta.entries[i]
        if(businessInput(entry)){
          const source=entry.details?.source,id=entry.details?.packetId
          if(active)active.next=entry
          active=source?.kind==='conversation-router'&&id?{input:entry,source,entries:[]}:undefined
          if(active){
            if(!inputs.has(id))inputs.set(id,[])
            inputs.get(id).push(active)
          }
        }else if(active)active.entries.push(entry)
        if((i+1)%4096===0)await yieldToHost()
      }
      for(let i=0;i<delta.audit.length;i++){
        const item=delta.audit[i]
        if(item.domain==='admission'&&item.kind==='admitted'){
          const id=item.payload?.id
          receipts.set(id,receipts.has(id)?null:item.payload?.entryId)
        }
        if((i+1)%4096===0)await yieldToHost()
      }
      cut=delta.cut
      return {header:delta.header,recoveryTurn({conversationId,generation,eventId,packetId}){
        const matches=(inputs.get(packetId)??[]).filter(({source})=>source.conversationId===conversationId
          &&source.generation===generation&&source.eventIds?.includes(eventId))
        if(matches.length!==1||!receipts.has(packetId)||receipts.get(packetId)!==matches[0].input.id)return
        const turn=matches[0]
        const nextId=turn.next?.details?.packetId
        return {id:packetId,eventIds:turn.source.eventIds,entries:turn.entries,
          steered:Boolean(nextId&&receipts.has(nextId)&&receipts.get(nextId)===turn.next.id)}
      }}
    },
  }
}

function committedRouterTurn(native,{conversationId,generation,eventId,packetId}){
  if(native.recoveryTurn)return native.recoveryTurn({conversationId,generation,eventId,packetId})
  const entries=native.entries
  const inputs=entries.filter(entry=>businessInput(entry)
    &&entry.details?.source?.kind==='conversation-router'&&entry.details.source.conversationId===conversationId
    &&entry.details.source.generation===generation&&entry.details.source.eventIds?.includes(eventId)
    &&(!packetId||entry.details.packetId===packetId))
  if(inputs.length!==1)return
  const input=inputs[0],id=input.details.packetId
  const receipts=native.audit.filter(item=>item.domain==='admission'&&item.kind==='admitted'&&item.payload?.id===id)
  if(receipts.length!==1||receipts[0].payload.entryId!==input.id)return
  // Later channels can advance the shared journal; their calls cannot
  // establish anything about this exact admitted turn.
  const suffix=entries.slice(entries.indexOf(input)+1)
  const end=suffix.findIndex(businessInput)
  return {id,eventIds:input.details.source.eventIds,entries:end<0?suffix:suffix.slice(0,end)}
}
export function routerProviderUnavailable(message){
  return message?.role==='assistant'&&message.stopReason==='error'
    &&(/\bmodel_unavailable\b/i.test(message.errorMessage??'')||classifyPiFailure(message)?.code==='QUOTA')
}

export function routerModelUnavailable(message){
  return routerProviderUnavailable(message)||message?.role==='assistant'&&message.stopReason==='error'
    &&classifyPiFailure(message)?.code==='CONTEXT_WINDOW_EXCEEDED'
}

export function failedRouterPacket(native,scope,{includeAborted=false}={}){
  const terminal=committedRouterTurn(native,scope)?.entries.findLast(entry=>entry.type==='message'&&entry.message.role!=='system')
  return routerModelUnavailable(terminal?.message)||includeAborted&&terminal?.message.role==='assistant'&&terminal.message.stopReason==='aborted'
}

export function noEffectRouterPacket(native,scope,{staleReminderTaskId,requireInterrupted=false,requireSteeredControlRead=false}={}){
  const turn=committedRouterTurn(native,scope)
  if(!turn||requireSteeredControlRead&&!turn.steered)return
  const calls=new Map(),controlReads=new Map(),seen=new Set()
  let successfulControlRead=false
  const lastMessage=turn.entries.findLast(entry=>entry.type==='message'&&entry.message.role!=='system')
  if(requireInterrupted&&!(lastMessage?.message.role==='assistant'&&['error','aborted'].includes(lastMessage.message.stopReason)))return
  for(const entry of turn.entries){
    if(entry.type==='custom'&&entry.customType==='night.audit'&&['task','job'].includes(entry.data?.domain))return
    if(entry.type!=='message')continue
    const message=entry.message
    if(message.role==='assistant'){
      if(entry===lastMessage&&message.stopReason==='aborted')continue
      for(const call of message.content.filter(block=>block.type==='toolCall')){
        if(seen.has(call.id))return
        seen.add(call.id)
        if(!observationalCall(call))calls.set(call.id,{assistant:entry,call})
        else if(call.name==='resident_delegate')controlReads.set(call.id,call.name)
      }
    }else if(message.role==='toolResult'){
      const controlRead=controlReads.get(message.toolCallId)
      if(controlRead){
        if(message.toolName!==controlRead||message.isError!==false)return
        controlReads.delete(message.toolCallId)
        successfulControlRead=true
        continue
      }
      const pending=calls.get(message.toolCallId)
      if(pending||!readOnly.has(message.toolName)){
        // Pi uses the same name for other readers. Only a matching successful
        // native memory result proves this invocation was an observation.
        const memoryRead=pending?.call.name==='read'&&message.toolName==='read'&&message.isError===false
          &&message.details?.nativeResult?.value?.kind==='night-router-memory-file'
        const receipt=message.details?.nativeResult?.value
        const staleReminderCheck=turn.eventIds.length===1&&typeof staleReminderTaskId==='string'&&residentActionName(pending?.call.name,pending?.call.arguments)==='review-self-check'
          &&message.toolName===pending.call.name&&message.isError===false
          &&residentActionArgs(pending.call.name,pending.call.arguments)?.eventId===scope.eventId
          &&residentActionArgs(pending.call.name,pending.call.arguments)?.taskIds?.length===1
          &&residentActionArgs(pending.call.name,pending.call.arguments)?.taskIds?.[0]===staleReminderTaskId
          &&receipt?.status==='stale-task-reminder'&&receipt.eventId===scope.eventId&&receipt.taskId===staleReminderTaskId&&receipt.readOnly===true
        if(!memoryRead&&!staleReminderCheck&&(!pending||!native.header?.id||!routerCallNotStarted(turn.entries,{sessionId:native.header.id,packetId:turn.id,...pending,result:entry})))return
        calls.delete(message.toolCallId)
      }
    }
  }
  if(!calls.size&&!controlReads.size&&(!requireSteeredControlRead||successfulControlRead))return turn.id
}

// These tools synchronously return the durable action/outbox receipt or
// accept a separately durable background review. A successful receipt is
// not evidence that the background review, task or send itself is complete.
const selfCheckActionReceipts=new Set(['review-self-check','resident_task_action','resident_progress_follow_up','resident_external_progress_put','resident_external_progress_remove','resident_external_progress_check',
  'record-historical-review','plan-work','resident_task_close','resident_task_delivered','resident_dependency_evaluate','resident_router_reply','resident_router_settle'])
function receiptedRouterTurn(native,scope){
  const turn=committedRouterTurn(native,scope)
  if(!turn)return
  const calls=new Map()
  const seen=new Set()
  const lastMessage=turn.entries.findLast(entry=>entry.type==='message'&&entry.message.role!=='system')
  const effects=[]
  for(const entry of turn.entries){
    if(entry.type==='custom'&&entry.customType==='night.audit'&&['task','job'].includes(entry.data?.domain))return
    if(entry.type!=='message')continue
    const message=entry.message
    if(message.role==='assistant'){
      // Pi never dispatches calls from terminal aborted generation.
      if(entry===lastMessage&&message.stopReason==='aborted')continue
      for(const call of message.content.filter(block=>block.type==='toolCall')){
        if(seen.has(call.id)||!observationalCall(call)&&!selfCheckActionReceipts.has(residentActionName(call.name,call.arguments)))return
        seen.add(call.id)
        calls.set(call.id,call)
      }
    }else if(message.role==='toolResult'){
      const call=calls.get(message.toolCallId),name=call?.name
      if(!name||name!==message.toolName||message.isError&&!readOnly.has(name))return
      calls.delete(message.toolCallId)
      if(selfCheckActionReceipts.has(residentActionName(name,call.arguments)))effects.push({call,message})
    }else if(message.role==='user')return
  }
  // Complete native tool receipts prove the turn may yield. They don't say
  // which receipt is handled: only Router may settle those events.
  if(calls.size===0)return {turn,effects}
}

export function receiptedOtherSourceReplies(native,scope,pending,batch){
  if(pending.kind!=='source.message'||!pending.sourceId||batch.length<2||!isGlobalRouter(native.header))return
  const proof=receiptedRouterTurn(native,scope)
  if(!proof?.effects.length)return
  const siblings=batch.filter(event=>event.id!==pending.id&&event.kind==='source.message'&&event.sourceId!==pending.sourceId)
  if(proof.effects.every(({call,message})=>{
    const receipt=message.details?.nativeResult?.value
    const notice=receipt?.notification
    if(call.name!=='resident_router_reply'||message.isError!==false||receipt?.sourceProcessed!==true
      ||notice?.kind!=='router-reply'||notice.payload?.conversationId!==scope.conversationId
      ||notice.payload?.replyPurpose!=='direct-answer')return false
    return siblings.some(event=>proof.turn.eventIds.includes(event.id)&&event.sourceId===call.arguments?.sourceId
      &&event.sourceId===notice.payload.sourceId&&event.messageVersion===call.arguments?.messageVersion
      &&event.messageVersion===notice.payload.sourceVersion)
  }))return proof.turn.id
}

export function settledSelfCheckPacket(native,scope){
  const proof=receiptedRouterTurn(native,scope)
  if(proof?.effects.length)return proof.turn.id
}

export function receiptedOtherTaskContinuation(native,scope,taskId){
  if(!scope.packetId||!taskId||!isGlobalRouter(native.header))return
  const proof=receiptedRouterTurn(native,scope)
  if(proof?.turn.eventIds.length!==1||proof.effects.length!==1)return
  const [{call,message}]=proof.effects
  const args=residentActionArgs(call.name,call.arguments),result=message.details?.nativeResult?.value?.result
  if(residentActionName(call.name,call.arguments)!=='resident_task_action'||typeof args?.taskId!=='string'||args.taskId===taskId
    ||typeof args.operationId!=='string'||!args.operationId
    ||!(args.kind==='reopen'&&args.sameGoal===true||args.kind==='resume'&&args.humanRequestId===undefined)
    ||message.isError!==false||result?.task?.taskId!==args.taskId||typeof result.wakeId!=='string')return
  const operationId=/^wake:router-action:(router-operation:[a-f0-9]{64})$/.exec(result.wakeId)?.[1]
  if(operationId)return {taskId:args.taskId,operationId,wakeId:result.wakeId}
}

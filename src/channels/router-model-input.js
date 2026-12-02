import {completionResultView} from './router-task-context.js'
import {routerTriageConclusion} from './triage-conclusion.js'
import {conversationSource} from './message-safety.js'

const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,value[key]]))

// Live and interrupted settlements must commit the same idempotency request.
export function followUpSettlementArgs(packetSource,args){
  const id=packetSource.eventIds?.[0]
  if(packetSource.kind!=='conversation-router'||packetSource.eventIds?.length!==1||!id||
    args.eventIds.length!==1||args.eventIds[0]!==id||args.inspectionReviews?.length||args.noTaskDispositions?.length)return null
  return {eventIds:[id],followUpEventId:id}
}

/** Model input is a business view, never a replacement for the durable inbox.
 * Keep user text, quotes and attachments exact. Delivery receipts, retry tokens,
 * duplicate identifiers and source-processing bookkeeping stay with the Host.
 */
export function routerModelEvent(event,{compactCompletion=false,fullSelfCheckIds=false}={}){
  const view=pick(event,['id','kind','sourceId','messageVersion','taskId','taskEventId','directRouter','suppressChannelOutcome'])
  if(event.kind==='router.follow-up')view.followUp=pick(event.wake,['occurrenceAt','sourceId','sourceVersion','actorId','instruction'])
  if(event.selfCheck)view.selfCheck=!fullSelfCheckIds&&event.kind==='router.self-check'&&event.selfCheck.taskIds.length>200?{...event.selfCheck,taskIds:event.selfCheck.taskIds.slice(0,200),totalTasks:event.selfCheck.taskIds.length}:event.selfCheck
  if(event.schedule)view.schedule=event.schedule
  if(event.assessmentReplacement){
    const {destinationName,textAlreadyDelivered}=event.assessmentReplacement
    view.replaceUnsentReply={tool:destinationName?'resident_channel_send':'resident_router_reply',
      ...destinationName?{destinationName}:{},...textAlreadyDelivered?{textAlreadyDelivered}:{}}
  }
  if(event.outcomeAssessment)view.outcomeAssessment={review:event.outcomeAssessment.review,...event.outcomeReviewRequested?(event.outcomeAssessment.failureCode?{failureCode:event.outcomeAssessment.failureCode}:{}):{decision:event.outcomeAssessment.decision}}
  if(event.kind==='router.dependency-recheck')view.dependencyRecheck=event.dependencyRecheck
  if(event.kind==='router.lookup.completed'||event.kind==='router.self-check.completed')view.lookupResult=pick(event.lookupResult,['lookupId','sourceId','messageVersion','state','completedAt','summary','limitations','selfCheckDiagnostics','nextCursor','retryCursor'])
  if(event.kind==='router.lookup.completed'&&event.lookupResult?.state==='completed'){
    if(event.lookupResult.linkEvidence)view.lookupResult.linkEvidence=event.lookupResult.linkEvidence
    if(event.lookupResult.linkEvidenceTruncated)view.lookupResult.linkEvidenceTruncated=true
  }
  if(event.kind==='router.self-check.completed'&&event.lookupResult?.snapshots)view.lookupResult.snapshots=event.lookupResult.snapshots
  if(event.kind==='router.materials.completed')Object.assign(view,pick(event,['materialsResult','materialsRequest']))
  if(event.kind==='operator.message')view.operator=pick(event.operator,['requestId','actorId','text','destination'])
  if(event.source){
    const source=conversationSource(event.source)
    view.source=pick(source,['sourceId','conversationId','messageId','version','actorId','senderName','channel','text','quote','resources','timestamp','retracted','authorizationRevoked','triageHold','archiveRestoreHold'])
  }else Object.assign(view,pick(event,['sourceId','messageVersion']))
  const conclusion=routerTriageConclusion(event)
  if(conclusion)view.triageConclusion=conclusion
  if(event.triageReply){
    const reply=event.triageReply
    // State must not be interpreted as a receipt: prepared/unknown is not sent.
    view.triageReply={id:reply.id,kind:reply.kind,state:reply.state,payload:{text:reply.payload?.text}}
  }
  // Task event payloads carry completion/effect evidence, not source delivery
  // bookkeeping. Preserve their exact semantics until a dedicated DTO exists.
  if(event.taskEvent!==undefined)view.taskEvent=compactCompletion&&event.taskEvent.kind==='task.completed'?{...pick(event.taskEvent,['id','kind','taskId','commandId','taskDecisionReceiptId','requirementRevision','controlRevision','contextRevision','runSequence','leaseEpoch','recordedAt']),result:completionResultView(event.taskEvent.result),detailAvailable:true}:event.taskEvent
  return view
}

const routerPacketPrefix='Router 请求：'

/** Lookup callbacks are evidence for one admitted turn, not new standing
 * knowledge. The exact input remains durable for audit and resume identity;
 * prune the previous callback only in the model transport copy. */
export function redactHistoricalRouterLookups(messages,isCurrent){
  const redact=text=>{
    if(typeof text!=='string'||!text.startsWith(routerPacketPrefix))return text
    let body
    try{body=JSON.parse(text.slice(routerPacketPrefix.length))}catch{return text}
    if(!Array.isArray(body?.events)||!body.events.some(event=>event?.kind==='router.lookup.completed'&&event.lookupResult))return text
    return routerPacketPrefix+JSON.stringify({...body,events:body.events.map(event=>
      event?.kind==='router.lookup.completed'&&event.lookupResult?{...event,lookupResult:{
        ...pick(event.lookupResult,['lookupId','sourceId','messageVersion','completedAt']),
        state:'historical',
      }}:event)})
  }
  return messages.map(message=>{
    if(message.role!=='custom'||message.customType!=='night.business-input'||message.details?.source?.kind!=='conversation-router'
      ||isCurrent(message.details.packetId,message.details.source))return message
    if(typeof message.content==='string'){
      const content=redact(message.content)
      return content===message.content?message:{...message,content}
    }
    if(!Array.isArray(message.content))return message
    let changed=false
    const content=message.content.map(block=>{
      if(block?.type!=='text')return block
      const text=redact(block.text)
      if(text===block.text)return block
      changed=true
      return {...block,text}
    })
    return changed?{...message,content}:message
  })
}

export function routerModelBody(row,batch,options={}){
  return {conversationId:row.id,generation:row.generation,events:batch.map(event=>routerModelEvent(event,options))}
}

/** 128 KiB packing target, not a truncation limit. A single larger original is
 * delivered intact and alone; never silently drop the tail of user instructions.
 */
export function routerModelBatch(row,inbox){
  const batch=[]
  let users=0
  for(const event of inbox){
    if(batch.length&&[event.kind,batch[0].kind].some(kind=>['router.follow-up','router.self-check','router.dependency-recheck','router.reuse.result','router.schedule'].includes(kind)))break
    if(batch.length&&(event.kind==='router.self-check.completed'||batch[0].kind==='router.self-check.completed')
      &&(event.kind!==batch[0].kind||!event.selfCheck?.readyAt||event.selfCheck.readyAt!==batch[0].selfCheck?.readyAt||event.selfCheck.round!==batch[0].selfCheck?.round))break
    if(batch.length&&(event.outcomeAssessment||batch[0].outcomeAssessment))break
    if(batch.length&&(event.kind==='operator.message')!==(batch[0].kind==='operator.message'))break
    if(batch.length&&(event.suppressChannelOutcome===true)!==(batch[0].suppressChannelOutcome===true))break
    if(['source.message','operator.message'].includes(event.kind)&&users>=15)break
    const candidate=[...batch,event]
    if(batch.length&&Buffer.byteLength(JSON.stringify(routerModelBody(row,candidate)))>131072)break
    batch.push(event)
    if(['source.message','operator.message'].includes(event.kind))users++
  }
  return batch
}

import {GLOBAL_ROUTER_SCOPE,GLOBAL_ROUTER_SESSION} from '../../../src/channels/router-identity.js'
import {calculateContextTokens,estimateTokens} from '@earendil-works/pi-coding-agent'
import {getCurrentSystemMessage} from '@earendil-works/pi-ai'
import {officialConversationContextBudget} from '../../../src/runtime/pi-official-settings.js'
import {estimateBreakdown,routerRequestUsage} from '../../../src/runtime/router-request-usage.js'

// Keep only numeric detail for the current Pi leaf. A polling request never
// re-estimates the same projection or opens a cold session.
const breakdowns=new WeakMap()
function classify(session,total){
 const manager=session.sessionManager,leaf=manager?.getLeafId?.()
 let detail=breakdowns.get(session)
 if(leaf&&!(detail?.manager===manager&&detail.leaf===leaf)){
  const {messages}=manager.buildSessionProjection()
  detail={manager,leaf,counts:estimateBreakdown(messages)}
  breakdowns.set(session,detail)
 }
 return classifiedRows(leaf&&detail?detail.counts:{},total)
}
function classifiedRows(counts,total) {
 const classified=Object.entries(counts)
 const sum=classified.reduce((n,[,tokens])=>n+tokens,0)
 if(!classified.every(([,tokens])=>Number.isSafeInteger(tokens)&&tokens>=0))return [{key:'unclassified',tokens:total}]
 // The provider reports the total, not per-category usage. If content estimates
 // exceed it, use them as weights without replacing the native total.
 const scale=sum>total?total/sum:1
 let estimated=0,allocated=0
 const rows=classified.flatMap(([key,tokens])=>{
  estimated+=tokens
  const end=estimated===sum?Math.min(sum,total):Math.floor(estimated*scale)
  const next=end-allocated
  allocated=end
  return next>0?[{key,tokens:next}]:[]
 })
 if(allocated<total)rows.push({key:'unclassified',tokens:total-allocated})
 return rows
}

const unavailable={status:'unavailable'}

function requestContextWindow(session,windowFor,basis) {
 const sample=routerRequestUsage(session)
 if (!sample) return nativeContextWindow(session,windowFor)
 const {model,estimatedInputTokens,counts,at,measured,result,lastOverflow,providerCount}=sample
 let budget
 try{budget=windowFor(model)}catch{return unavailable}
 const providerInput=measured?{tokens:measured.inputTokens,at:measured.at,sameRequest:measured.requestId===sample.requestId}:undefined
 const overflow=result?.upstreamInputTokens>0&&result?.upstreamInputLimit>0
  ?{tokens:result.upstreamInputTokens,limit:result.upstreamInputLimit}:undefined
 const tokens=providerCount?.tokens??estimatedInputTokens
 return {status:'ready',basis,tokens,contextWindow:budget,modelWindow:model.contextWindow,
  categories:classifiedRows(counts,tokens),requestAt:at,providerInput,providerCount,overflow,...lastOverflow?{lastOverflow}:{}}
}

const globalRequestContextWindow=session=>requestContextWindow(session,model=>officialConversationContextBudget(model,'ROUTER').budgetTokens,'router-request-estimate')

export function globalRouterContextWindow(agents){
 const actor=agents?.get?.(GLOBAL_ROUTER_SESSION),session=actor?.piSession,meta=actor?.metadata
 if(!actor)return {...unavailable,reason:'not-loaded'}
 if(actor.id!==GLOBAL_ROUTER_SESSION||session?.sessionId!==GLOBAL_ROUTER_SESSION||meta?.runtimeOwner!=='conversation-router'
   ||meta.conversationId!==GLOBAL_ROUTER_SCOPE||meta.generation!==1||actor.lifecycle?.signal.aborted||typeof session.getContextUsage!=='function')return unavailable
 return globalRequestContextWindow(session)
}
export async function routerContextWindow(tasks, agents, conversationId) {
 if(!tasks?.store?.query||!agents?.get)return unavailable
 const row=await tasks.store.query({kind:'router.get',conversationId})
 if(!row)return {...unavailable,reason:'not-started'}
 if(row.id!==conversationId||row.phase!=='active'||!Number.isSafeInteger(row.generation)||row.generation<1||!row.activeSessionId)return unavailable
 const shared=row.sharedSessionId===GLOBAL_ROUTER_SESSION,sessionId=shared?row.sharedSessionId:row.activeSessionId
 const actor=agents.get(sessionId),session=actor?.piSession,meta=actor?.metadata
 if(!actor)return {...unavailable,reason:'not-loaded'}
 if(actor.id!==sessionId||session?.sessionId!==sessionId||meta?.runtimeOwner!=='conversation-router'||meta.conversationId!==(shared?GLOBAL_ROUTER_SCOPE:conversationId)||meta.generation!==(shared?1:row.generation)||actor.lifecycle?.signal.aborted||typeof session.getContextUsage!=='function')return unavailable
 const current=await tasks.store.query({kind:'router.get',conversationId})
 if((current?.sharedSessionId??current?.activeSessionId)!==sessionId||current.generation!==row.generation||current.phase!=='active'||agents.get(sessionId)!==actor||actor.lifecycle?.signal.aborted)return unavailable
 return shared?globalRequestContextWindow(session):nativeContextWindow(session,model=>officialConversationContextBudget(model,'ROUTER').budgetTokens)
}

export async function taskContextWindow(readTask, agents, taskId, {persistence,describeModel}={}) {
 const task=await readTask()
 if(!task||task.taskId!==taskId)return null
 const sessionId=task.session?.sessionId??task.sessionId
 const bound=task.session?.sessionBound??task.sessionBound
 if(!sessionId||bound===false)return {...unavailable,reason:'task-not-started'}
 const actor=agents?.get?.(sessionId),session=actor?.piSession
 if(actor&&(actor.id!==sessionId||session?.sessionId!==sessionId||actor.metadata?.agentPreset!=='night-bot-task'||actor.lifecycle?.signal.aborted))return unavailable
 const result=actor?undefined:await committedTaskContext(persistence,describeModel,taskId,sessionId)
 const current=await readTask()
 if(!current||current.taskId!==taskId)return null
 if(current.groupId!==task.groupId||(current.session?.sessionId??current.sessionId)!==sessionId||
    (current.session?.sessionBound??current.sessionBound)!==bound||agents?.get?.(sessionId)!==actor||actor?.lifecycle?.signal.aborted)return unavailable
 return actor?requestContextWindow(session,model=>model.contextWindow,'work-request-estimate'):result
}

// Reconstruct only the selected, strictly committed Pi context. This is not
// cumulative API usage, nor is it obtained by starting an idle execution.
async function committedTaskContext(persistence,describeModel,taskId,sessionId) {
 if(!persistence?.readNative)return {...unavailable,reason:'task-not-loaded'}
 try {
  const saved=await persistence.readNative(sessionId,{requireComplete:true})
  const ids=saved.audit?.filter(row=>row.domain==='task'&&row.kind==='identity')??[]
  if(saved.header?.id!==sessionId||ids.length!==1||ids[0].version!==1||ids[0].payload?.taskId!==taskId||ids[0].payload?.sessionId!==sessionId)return unavailable
  const projection=saved.context?.projection
  if(!Array.isArray(projection?.entries)||!Array.isArray(projection.messages)||!Array.isArray(saved.entries))return unavailable
  const indexed=new Map(saved.entries.map((entry,index)=>[entry.id,{entry,index}]))
  let boundary=-1
  for(let entry=saved.entries.at(-1);entry;entry=indexed.get(entry.parentId)?.entry){
   if(entry.type==='compaction'||entry.type==='context_edit'){boundary=indexed.get(entry.id).index;break}
  }
  let usageIndex=-1, measured=0, latestModel, offset=0
  for(const {sourceEntry,messages} of projection.entries){
   for(const message of messages){
    if(message.role==='assistant'&&message.stopReason!=='aborted'&&message.stopReason!=='error'){
     if(message.provider&&message.model)latestModel={provider:message.provider,modelId:message.model}
     const tokens=message.usage&&calculateContextTokens(message.usage)
     if((indexed.get(sourceEntry.id)?.index??-1)>boundary&&Number.isSafeInteger(tokens)&&tokens>0){usageIndex=offset;measured=tokens}
    }
    offset++
   }
  }
  const messages=projection.messages
  if(offset!==messages.length)return unavailable
  const system=getCurrentSystemMessage(messages)
  const tokens=usageIndex>=0?measured+messages.slice(usageIndex+1).reduce((n,msg)=>n+estimateTokens(msg),0):
    messages.reduce((n,msg)=>n+(msg.role==='system'?0:estimateTokens(msg)),system?estimateTokens(system):0)
  if(!Number.isSafeInteger(tokens)||tokens<=0)return unavailable
  const model=projection.model??latestModel
  let contextWindow
  if(model&&describeModel)try{
   const current=await describeModel(model.provider,model.modelId)
   const value=current?.context?.contextWindow
   if(Number.isSafeInteger(value)&&value>0)contextWindow=value
  }catch{/* An unavailable model does not erase the verified token count. */}
  if(persistence.readNativeDigest&&saved.journalDigest&&await persistence.readNativeDigest(sessionId)!==saved.journalDigest)return unavailable
  return {status:'ready',basis:'pi-committed-context-estimate',tokens,...contextWindow?{contextWindow,windowBasis:'current-model-config'}:{},categories:classifiedRows(estimateBreakdown(messages),tokens)}
 }catch{return {...unavailable,reason:'task-history-unavailable'}}
}

function nativeContextWindow(session,windowFor) {
 let usage,budget
 try{
  usage=session.getContextUsage()
  const model=session.routedModel?.model??session.model
  if(model?.contextWindow!==usage?.contextWindow||!Number.isSafeInteger(usage?.contextWindow)||usage.contextWindow<=0)return unavailable
  budget=windowFor(model)
 }catch{return unavailable}
 if(usage.tokens===null)return {...unavailable,reason:'awaiting-model-usage'}
 if(!Number.isSafeInteger(usage.tokens)||usage.tokens<=0)return unavailable
 let categories
 try{categories=classify(session,usage.tokens)}catch{categories=[{key:'unclassified',tokens:usage.tokens}]}
 return {status:'ready',basis:'pi-context-estimate',tokens:usage.tokens,contextWindow:budget,modelWindow:usage.contextWindow,categories}
}

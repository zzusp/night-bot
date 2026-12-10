import {estimateTokens} from '@earendil-works/pi-coding-agent'
import {getCurrentSystemMessage} from '@earendil-works/pi-ai'

const requests = new WeakMap()

export function routerRequestUsage(session) {
 return requests.get(session)
}

export function captureRouterRequestUsage(session, measurement) {
 const previous = requests.get(session)
 if (measurement.phase === 'request') {
  const {requestId, at, model, messages, estimatedInputTokens} = measurement
  requests.set(session, {requestId, at, model: {id: model.id, provider: model.provider, contextWindow: model.contextWindow},
   estimatedInputTokens, counts: estimateBreakdown(messages), measured: previous?.measured, lastOverflow: previous?.lastOverflow})
 } else if (previous?.requestId === measurement.requestId && measurement.phase === 'count') {
  requests.set(session,{...previous,providerCount:{tokens:measurement.countedInputTokens,at:measurement.countedAt}})
 } else if (previous?.requestId === measurement.requestId) {
  const {at, inputTokens, upstreamInputTokens, upstreamInputLimit, requestShape} = measurement
  const lastOverflow = upstreamInputTokens>0&&upstreamInputLimit>0
   ? {tokens:upstreamInputTokens,limit:upstreamInputLimit,estimatedInputTokens:previous.estimatedInputTokens,at,...requestShape?{requestShape}:{}}
   : previous.lastOverflow
  requests.set(session, {...previous,lastOverflow, result: {at, upstreamInputTokens, upstreamInputLimit, requestShape},
   measured: inputTokens === undefined ? previous.measured : {requestId: measurement.requestId, at, inputTokens}})
 }
}


const skillReads=new Set(['skill','resident_skill_query'])
const memoryReads=new Set(['memory_index','memory_read','memory_search','resident_memory_review'])
export function estimateBreakdown(messages){
 const counts={messages:0,skills:0,memory:0,systemTools:0,system:0,tools:0}
 const current=getCurrentSystemMessage(messages)
 if(current){
  const {toolsAdded,sections,...prompt}=current, remaining={...sections}
  const estimate=()=>estimateTokens({...prompt,sections:remaining})
  let tokens=estimateTokens(current)
  // Subtract native token estimates of successive disjoint prompt parts, so
  // independent rounding never manufactures extra tokens.
  const take=(key,section)=>{delete remaining[section];const next=estimate();counts[key]+=tokens-next;tokens=next}
  take('systemTools','tools')
  take('skills','skills')
  take('memory','night_memory_index')
  take('messages','night_current_input_reference')
  counts.system=tokens
 }
 for(const message of messages){
  switch(message.role){
   case 'custom':
    if(message.customType==='night.business-input'||message.customType==='night.router-handoff')counts.messages+=estimateTokens(message)
    else if(message.customType==='night.skill-version-notice')counts.skills+=estimateTokens(message)
    break
   case 'user':case 'assistant':case 'branchSummary':case 'compactionSummary':
    counts.messages+=estimateTokens(message);break
   case 'toolResult':
    counts[!message.isError&&skillReads.has(message.toolName)?'skills':!message.isError&&memoryReads.has(message.toolName)?'memory':'tools']+=estimateTokens(message);break
   case 'bashExecution':counts.tools+=estimateTokens(message);break
  }
 }
 return counts
}

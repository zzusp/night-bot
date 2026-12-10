import test from 'node:test'
import assert from 'node:assert/strict'
import {routerContextWindow, globalRouterContextWindow, taskContextWindow} from '../server/router-context-window.js'
import {captureRouterRequestUsage} from '../../../src/runtime/router-request-usage.js'
import {GLOBAL_ROUTER_SCOPE,GLOBAL_ROUTER_SESSION} from '../../../src/channels/router-identity.js'
function fixture(){
 const row={id:'room',phase:'active',generation:2,activeSessionId:'router-2'}
 const actor={id:'router-2',metadata:{runtimeOwner:'conversation-router',conversationId:'room',generation:2},lifecycle:{signal:new AbortController().signal},piSession:{sessionId:'router-2',model:{provider:'fixture',id:'model',contextWindow:1000000},getContextUsage:()=>({tokens:820000,contextWindow:1000000,secret:'never expose'})}}
 return {row,actor,tasks:{store:{query:async()=>row}},agents:{get:()=>actor}}
}
test('live current Pi estimate exposes numbers only and its effective window',async()=>{
 const f=fixture();assert.deepEqual(await routerContextWindow(f.tasks,f.agents,'room'),{status:'ready',basis:'pi-context-estimate',tokens:820000,contextWindow:472000,modelWindow:1000000,categories:[{key:'unclassified',tokens:820000}]})
})
test('classifies the current Pi projection without counting superseded system sections; reuses only the same leaf',async()=>{
 const f=fixture();let reads=0,leaf='latest',total=40
 const text=n=>[{type:'text',text:n}]
 const messages=[
  {role:'system',content:'',sections:{rules:'x'.repeat(400),skills:'old '.repeat(100)},timestamp:1},
  {role:'system',content:'',sections:{rules:'abcdefgh',skills:'abcd',night_memory_index:'index123',tools:'list'},toolsAdded:[{name:'read'}],timestamp:2},
  {role:'custom',customType:'night.business-input',content:text('incoming'),timestamp:3},
  {role:'assistant',content:text('done'),timestamp:4},
  {role:'compactionSummary',summary:'summ',timestamp:5},
  {role:'toolResult',content:text('tool'),timestamp:6},
  {role:'custom',customType:'other',content:text('private'),timestamp:7},
  {role:'toolResult',toolName:'resident_skill_query',content:text('body'),timestamp:8},
  {role:'toolResult',toolName:'resident_memory_review',content:text('note'),timestamp:9},
  {role:'toolResult',toolName:'resident_memory_review',isError:true,content:text('oops'),timestamp:10},
 ]
 f.actor.piSession.getContextUsage=()=>({tokens:total,contextWindow:1000000})
 f.actor.piSession.sessionManager={getLeafId:()=>leaf,buildSessionProjection:()=>{reads++;return {messages}}}
 const get=async()=>(await routerContextWindow(f.tasks,f.agents,'room')).categories
 assert.deepEqual(await get(),[{key:'messages',tokens:4},{key:'skills',tokens:2},{key:'memory',tokens:3},{key:'systemTools',tokens:6},{key:'system',tokens:2},{key:'tools',tokens:2},{key:'unclassified',tokens:21}])
 assert.deepEqual(await get(),await get());assert.equal(reads,1)
 total=6;assert.deepEqual(await get(),[{key:'messages',tokens:1},{key:'memory',tokens:1},{key:'systemTools',tokens:2},{key:'system',tokens:1},{key:'tools',tokens:1}]);assert.equal(reads,1)
 total=40;leaf='after-edit';messages.splice(0,4)
 assert.deepEqual(await get(),[{key:'messages',tokens:1},{key:'skills',tokens:1},{key:'memory',tokens:1},{key:'tools',tokens:2},{key:'unclassified',tokens:35}]);assert.equal(reads,2)
})
for(const [name,change,reason] of [
 ['foreign conversation',f=>f.actor.metadata.conversationId='other'],['foreign generation',f=>f.actor.metadata.generation=1],
 ['foreign session',f=>f.actor.piSession.sessionId='other'],['task actor',f=>f.actor.metadata.runtimeOwner='execution'],
 ['no live handle',f=>f.agents.get=()=>undefined,'not-loaded'],['unknown after compaction',f=>f.actor.piSession.getContextUsage=()=>({tokens:null,contextWindow:1000000}),'awaiting-model-usage'],
 ['missing window',f=>f.actor.piSession.getContextUsage=()=>({tokens:20,contextWindow:0})],['no measured context',f=>f.actor.piSession.getContextUsage=()=>({tokens:0,contextWindow:1000000})],
 ['invalid count',f=>f.actor.piSession.getContextUsage=()=>({tokens:NaN,contextWindow:1000000})],['closed owner',f=>f.actor.lifecycle.signal=AbortSignal.abort()],
 ['changed owner during read',f=>{let n=0;f.tasks.store.query=async()=>++n===1?f.row:{...f.row,generation:3}}],
])test(name+' remains unavailable rather than zero',async()=>{const f=fixture();change(f);assert.deepEqual(await routerContextWindow(f.tasks,f.agents,'room'),{status:'unavailable',...reason&&{reason}})})


test('global Router distinguishes the selected outgoing request from the preceding provider measurement',()=>{
 const {actor,agents}=fixture(), session=actor.piSession
 actor.id=session.sessionId=GLOBAL_ROUTER_SESSION
 Object.assign(actor.metadata,{conversationId:GLOBAL_ROUTER_SCOPE,generation:1})
 const at='2026-12-09T07:05:56.000Z'
 const sample=(requestId,estimatedInputTokens)=>captureRouterRequestUsage(session,{phase:'request',requestId,at,model:session.model,
  estimatedInputTokens,messages:[{role:'user',content:'private request',timestamp:1}]})
 sample('first',73000)
 captureRouterRequestUsage(session,{phase:'result',requestId:'first',at,inputTokens:66566})
 assert.deepEqual(globalRouterContextWindow(agents).providerInput,{tokens:66566,at,sameRequest:true})
 sample('second',134715)
 captureRouterRequestUsage(session,{phase:'result',requestId:'first',at,inputTokens:42})
 let view=globalRouterContextWindow(agents)
 assert.equal(view.basis,'router-request-estimate')
 assert.equal(view.tokens,134715)
 assert.equal(view.categories.reduce((sum,row)=>sum+row.tokens,0),view.tokens)
 assert.deepEqual(view.providerInput,{tokens:66566,at,sameRequest:false})
 assert.doesNotMatch(JSON.stringify(view),/private request|first|second/)
 captureRouterRequestUsage(session,{phase:'result',requestId:'second',at,upstreamInputTokens:309665,upstreamInputLimit:272000})
 view=globalRouterContextWindow(agents)
 assert.deepEqual(view.overflow,{tokens:309665,limit:272000})
 assert.equal(view.tokens,134715)
})


test('live Work pairs supplier input and retains the rejected request after recovery',async()=>{
 const {actor,agents}=fixture(), s=actor.piSession
 actor.metadata.agentPreset='night-bot-task'
 const read=async()=>({taskId:'work',sessionId:s.sessionId,sessionBound:true})
 const at='2026-12-09T16:00:00.000Z'
 const sample=(requestId,estimatedInputTokens)=>captureRouterRequestUsage(s,{phase:'request',requestId,at,model:s.model,estimatedInputTokens,
  messages:[{role:'user',content:'never expose this content',timestamp:1}]})
 const get=()=>taskContextWindow(read,agents,'work')
 assert.equal((await get()).basis,'pi-context-estimate')
 sample('failed',122379)
 captureRouterRequestUsage(s,{phase:'result',requestId:'failed',at,upstreamInputTokens:276014,upstreamInputLimit:272000})
 let view=await get()
 assert.equal(view.basis,'work-request-estimate')
 assert.equal(view.contextWindow,1000000)
 assert.deepEqual(view.overflow,{tokens:276014,limit:272000})
 sample('recovery',47000)
 captureRouterRequestUsage(s,{phase:'result',requestId:'recovery',at,inputTokens:46311})
 view=await get()
 assert.equal(view.overflow,undefined)
 assert.deepEqual(view.lastOverflow,{tokens:276014,limit:272000,estimatedInputTokens:122379,at})
 assert.deepEqual(view.providerInput,{tokens:46311,at,sameRequest:true})
 assert.doesNotMatch(JSON.stringify(view),/never expose|failed|recovery/)
 actor.metadata.agentPreset='other'
 assert.equal((await get()).status,'unavailable')
})

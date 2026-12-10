import test from 'node:test'
import assert from 'node:assert/strict'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,requestTools,eventually} from './fixtures/resident-router-host.js'

test('Control accepts one complete source handoff and leaves unrelated decisions to Router',{timeout:nativeTestTimeout(60000)},async t=>{
 const taskId='original-work',sources=new Map(),handled=new Set(),outcomes=new Set()
 const workInputs=[],conflicts=[],runtimeEvents=[],sourceStateAfterAccept=new Map()
 let h
 const inboxDecision=(eventIds,extra={})=>({tool:'resident_delegate',args:{kind:'inbox-decision',
   inboxDecision:{operationId:'inbox:'+eventIds.join(','),eventIds,...extra}}})
 h=await residentRouterHost(t,async body=>{
   const tools=requestTools(body)
   if(tools.includes('task_result')){
    const text=requestText(body).join('\n')
    workInputs.push(text)
    return {tool:'task_result',args:{decision:{action:'complete',summary:'Fixture Work completed',evidence:[],limitations:[]}}}
   }
   const batch=requestEnvelope(body,'Router 请求：')
   if(!batch||!tools.includes('resident_delegate'))return {text:'Only the Router makes decisions'}
   assert.ok(!tools.includes('resident_router_settle'),'actual provider catalogue')
   assert.ok(!requestText(body).some(text=>text.includes('resident_router_settle')),'no legacy authored prompt')
   const schema=body.tools.find(tool=>tool.function.name==='resident_delegate').function.parameters
   assert.ok(schema.properties.inboxDecision)
   const events=batch.events
   runtimeEvents.push(...events)
   if(body.messages.at(-1)?.role==='tool'&&h.results.at(-1)?.args?.kind==='inbox-decision')return {text:'Decided'}
   for(const event of events.filter(e=>e.kind==='source.message')){
    const row=event.source
    if(!row||handled.has(event.id))continue
    handled.add(event.id);sources.set(row.text,{event,row})
    if(row.text==='Start original Work')return {tool:'resident_task_plan',args:{operationId:'seed',sourceId:row.sourceId,messageVersion:row.version,
     tasks:[{taskId,title:'Existing Work',objective:'Stay on this task',requirements:[],handoff:'Start original Work.'}],dependencies:[]}}
    if(row.text==='Hand off all of this request'||row.text==='Hand off, then reply separately'){
     const sourceHandled=row.text==='Hand off all of this request'
     return {tool:'resident_delegate',args:{kind:'supplement',taskId,taskAction:{operationId:'supplement:'+event.id,sourceId:row.sourceId,messageVersion:row.version,handoff:row.text, ...(sourceHandled?{sourceHandled:true}:{})}}}
    }
    if(row.text==='Background, no action')return inboxDecision([event.id],{noTaskDispositions:[{eventId:event.id,outcome:'context-only',reason:'For awareness only'}]})
   }
   if(body.messages.at(-1)?.role==='tool'&&h.results.at(-1)?.args?.taskAction?.sourceHandled){
    const [proof]=await h.query('router.batch-events',{conversationId:batch.conversationId,eventIds:[sources.get('Hand off all of this request').event.id]})
    assert.equal(proof.state,'consumed','source is consumed in the Work acceptance transaction')
    return {text:'No second operation needed for this source'}
   }
   const live=[]
   for(const event of events){
    const [row]=await h.query('router.batch-events',{conversationId:batch.conversationId,eventIds:[event.id]})
    if(row?.state==='pending')live.push(event)
   }
   if(!live.length)return {text:'Nothing remains'}
   const noReplyOutcomeEventIds=live.filter(event=>event.kind==='task.completed').map(event=>event.id)
   for(const id of noReplyOutcomeEventIds)outcomes.add(id)
   return inboxDecision(live.map(event=>event.id),{noReplyOutcomeEventIds})
 },{config:{globalRouter:true},strictModelDecisions:true,hostOptions:{rawInboxDecision:true},wrapStore:store=>({...store,async command(action){
   if(action.kind==='router.settle'&&action.args.eventIds.some(id=>id===sources.get('Hand off all of this request')?.event.id))
    conflicts.push(action.args.eventIds)
   const receipt=await store.command(action)
   const input=action.kind==='router.task-action'&&action.args.taskInput
   const source=input&&sources.get(input.text)
   if(source){
    const [row]=await store.query({kind:'router.batch-events',conversationId:action.args.conversationId,eventIds:[source.event.id]})
    sourceStateAfterAccept.set(input.text,row.state)
   }
   return receipt
 }})})
 await h.receive(channelMessage('first',{text:'Start original Work'}));await h.service.whenIdle()
 const original=await h.query('task.get',{taskId});assert.equal(original.status,'completed')
 await h.receive(channelMessage('fully-covered',{text:'Hand off all of this request'}));await h.service.whenIdle()
 assert.equal((await h.query('task.get',{taskId})).sessionId,original.sessionId)
 assert.ok(workInputs.some(text=>text.includes('Hand off all of this request')))
 assert.ok(h.results.some(row=>row.args?.taskAction?.sourceHandled&&JSON.stringify(row.result).includes('"sourceProcessed":true')))
 assert.deepEqual(conflicts,[])
 assert.ok(!runtimeEvents.some(event=>event.kind==='task.changed'),'the exact handoff notification was consumed without a second Router turn')
 await h.receive(channelMessage('reply-needed',{text:'Hand off, then reply separately'}));await h.service.whenIdle()
 await h.receive(channelMessage('no-reply',{text:'Background, no action'}));await h.service.whenIdle()
 assert.equal(sourceStateAfterAccept.get('Hand off all of this request'),'consumed')
 assert.equal(sourceStateAfterAccept.get('Hand off, then reply separately'),'pending')
 assert.equal(h.sent.length,0,'recording a decision is not a channel send')
 assert.ok(outcomes.size>=2,'Work outcomes still require Router decisions')
 assert.ok(h.results.some(row=>row.args?.inboxDecision?.noTaskDispositions?.some(item=>item.outcome==='context-only')&&!row.result.isError))
 assert.ok(!h.results.some(row=>row.name==='resident_router_settle'))
})

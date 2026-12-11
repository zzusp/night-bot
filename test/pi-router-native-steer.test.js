import test from 'node:test'
import assert from 'node:assert/strict'
import {GLOBAL_ROUTER_SESSION} from '../src/channels/router-identity.js'
import {channelMessage,eventually,requestEnvelope,requestText,requestTools,residentRouterHost} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

function settleMessages(events,operationId){
 const args={operationId,eventIds:events.map(event=>event.id),noTaskDispositions:events.map(event=>({
   eventId:event.id,outcome:'not-assigned',sourceQuote:event.source.text,reason:event.source.messageId
 }))}
 return {tool:'resident_delegate',args:{kind:'inbox-decision',inboxDecision:args}}
}

function observeNativeSteers(t,h){
 const actor=h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION),agent=actor.piSession.agent,steer=agent.steer,accepted=[]
 agent.steer=function(input){
  const result=steer.call(this,input)
  if(input.customType==='night.business-input'){
   const packet=requestEnvelope({messages:[input]},'Router 请求：')
   accepted.push({packetId:input.details.packetId,eventIds:input.details.source.eventIds,
     names:packet.events.map(item=>item.source?.messageId),versions:packet.events.map(item=>item.messageVersion)})
  }
  return result
 }
 t.after(()=>{agent.steer=steer})
 return {actor,accepted}
}

test('Router queues independent native FIFO inputs before the previous model reply and settles exact sources',{timeout:nativeTestTimeout(40000)},async t=>{
 const first=Promise.withResolvers(), finish=Promise.withResolvers(), collect=Promise.withResolvers(), allowCollect=Promise.withResolvers()
 const second=Promise.withResolvers(), finishSecond=Promise.withResolvers()
 t.after(()=>{finish.resolve();finishSecond.resolve();allowCollect.resolve()})
 let seen=[],scope,heldCollection=false
 const inputEvents=[]
 const h=await residentRouterHost(t,async request=>{
   const events=requestEnvelope(request,'Router 请求：')?.events
   if(!events?.length)return {text:'No work'}
   const names=events.map(event=>event.source.messageId)
   if(seen.some(e=>e.join(',')===names.join(',')))return {text:'done'}
   seen.push(names)
   if(names[0]==='steer-first'){
     scope=events[0].source.conversationId
     first.resolve()
     await finish.promise
     const [e]=events
     return {tool:'resident_router_reply',args:{operationId:'first-reply',sourceId:e.sourceId,messageVersion:e.messageVersion,replyPurpose:'direct-answer',text:'First reply'}}
   }
   if(names[0]==='steer-second'){
     const earlier=request.messages.flatMap(message=>message.role==='assistant'?message.tool_calls??[]:[])
       .find(call=>call.function.name==='resident_router_reply'&&JSON.parse(call.function.arguments).text==='First reply')
     assert.ok(earlier,'B can read the prior assistant action')
     const receipt=request.messages.find(message=>message.role==='tool'&&message.tool_call_id===earlier.id)
     assert.match(requestText({messages:[receipt]}).join('\n'),/"sourceProcessed"\s*:\s*true/,
       'B sees the exact tool result already committed by A')
     assert.ok(!requestText(request).some(text=>text.includes('steer-third')),'future native queue items are not current model input')
     second.resolve();await finishSecond.promise
   }
   inputEvents.push(...events)
   return settleMessages(events,'finish-'+names.join('-'))
 },{config:{globalRouter:true},strictModelDecisions:true,wrapStore:raw=>new Proxy({...raw},{get(target,key){
   if(key==='query')return async args=>{
     if(args.kind==='router.inbox-page'&&args.lane==='foreground'&&heldCollection){
       collect.resolve()
       await allowCollect.promise
     }
     return target.query(args)
   }
   const value=Reflect.get(target,key)
   return typeof value==='function'?value.bind(target):value
 }})})
 await h.receive(channelMessage('steer-first'))
 await first.promise
 const {actor,accepted}=observeNativeSteers(t,h)
 heldCollection=true
 await h.receive(channelMessage('steer-second'))
 await collect.promise
 await h.receive(channelMessage('steer-third'))
 heldCollection=false
 allowCollect.resolve()
 await eventually(()=>accepted.length===2,'both independent native steers queued before first model reply')
 assert.deepEqual(accepted.map(item=>item.names),[['steer-second'],['steer-third']])
 assert.ok(accepted.every(item=>item.eventIds.length===1&&actor.admission.status(item.packetId)==='pending'))
 assert.equal(h.sent.length,0)
 finish.resolve()
 await second.promise
 await h.receive(channelMessage('steer-fourth'))
 await eventually(()=>accepted.length===3,'fourth independent native steer queued while second provider request is running')
 assert.deepEqual(accepted.map(item=>item.names),[['steer-second'],['steer-third'],['steer-fourth']])
 finishSecond.resolve()
 await h.service.whenIdle()
 assert.deepEqual(seen,[['steer-first'],['steer-second'],['steer-third'],['steer-fourth']])
 assert.equal((await h.query('router.inbox',{conversationId:scope,limit:10})).length,0)
 const events=await h.query('router.batch-events',{conversationId:scope,eventIds:inputEvents.map(event=>event.id)})
 assert.deepEqual(events.map(event=>[event.source.messageId,event.sourceId,event.messageVersion,event.state,event.noTaskDisposition?.reason]),
   inputEvents.map(event=>[event.source.messageId,event.sourceId,event.messageVersion,'consumed',event.source.messageId]))
 assert.equal(h.sent.length,1)
})

for(const length of [16,20,21,31])test(`backlog (${length}) drains 15-message windows in arrival order`,{timeout:nativeTestTimeout(65000)},async t=>{
 const started=Promise.withResolvers(),firstRelease=Promise.withResolvers(),queryGate=Promise.withResolvers(),queryStarted=Promise.withResolvers()
 const names=Array.from({length},(_,i)=>'overflow-'+(i+1))
 const lastSlot=Promise.withResolvers(),releaseLastSlot=Promise.withResolvers()
 t.after(()=>{firstRelease.resolve();queryGate.resolve();releaseLastSlot.resolve()})
 let seen=[],closeGate=true
 const h=await residentRouterHost(t,async request=>{
  const es=requestEnvelope(request,'Router 请求：')?.events
  if(!es?.length)return {text:'Done'}
  const ids=es.map(e=>e.source.messageId)
  if(seen.some(e=>e.join(',')===ids.join(',')))return {text:'Done'}
  seen.push(ids)
  if(ids[0]==='overflow-start'){started.resolve();await firstRelease.promise}
  if(ids[0]===names[13]){lastSlot.resolve(ids);await releaseLastSlot.promise}
  return settleMessages(es,'settle-'+ids[0])
 },{config:{globalRouter:true},strictModelDecisions:true,wrapStore:store=>({...store,async query(q){if(closeGate&&q.kind==='router.inbox-page'&&q.lane==='foreground'){const page=await store.query(q);queryStarted.resolve();await queryGate.promise;return page}return store.query(q)}})})
 await h.receive(channelMessage('overflow-start'));await queryStarted.promise
 const {actor,accepted}=observeNativeSteers(t,h)
 for(const id of names)await h.receive(channelMessage(id))
 closeGate=false;queryGate.resolve()
 await started.promise
 await eventually(()=>accepted.length===14,'active packet plus 14 native steers')
 assert.deepEqual(accepted.map(item=>item.names),names.slice(0,14).map(id=>[id]))
 firstRelease.resolve()
 try{
  assert.deepEqual(await lastSlot.promise,[names[13]])
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.equal(accepted.length,14,'window does not accept more than 15 inputs')
  assert.equal(actor.piSession.agent.hasQueuedMessages(),false,'no new inputs over the window')
 }finally{releaseLastSlot.resolve()}
 await h.service.whenIdle()
 assert.deepEqual(seen,[['overflow-start'],...names.map(id=>[id])])
})

test('FIFO direct answers settle individually with exact source versions',{timeout:nativeTestTimeout(45000)},async t=>{
 const collecting=Promise.withResolvers(),collect=Promise.withResolvers()
 t.after(()=>collect.resolve())
 const observed=new Map()
 let paused=false
 const h=await residentRouterHost(t,request=>{
  const events=requestEnvelope(request,'Router 请求：')?.events
  if(!events?.length)return {text:'Done'}
  const event=events.find(item=>!observed.has(item.id))
  if(!event)return {text:'Done'}
  observed.set(event.id,event)
  assert.deepEqual(events.map(row=>row.source.messageId),[event.messageVersion===1?'batch-answer-1':'batch-answer-2'])
  return {tool:'resident_router_reply',args:{operationId:'answer-'+event.id,sourceId:event.sourceId,
    messageVersion:event.messageVersion,replyPurpose:'direct-answer',text:event.messageVersion===1?'The first item is ready.':'The revised item is ready.'}}
 },{config:{globalRouter:true},strictModelDecisions:true,wrapStore:store=>({...store,async query(q){
  if(!paused&&q.kind==='router.inbox-page'&&q.lane==='foreground'){
   paused=true;collecting.resolve();await collect.promise
  }
  return store.query(q)
 }})})
 await h.receive(channelMessage('batch-answer-1'));await collecting.promise
 await h.receive(channelMessage('batch-answer-2',{messageVersion:2}))
 collect.resolve();await h.service.whenIdle()
 const inputs=[...observed.values()]
 assert.deepEqual(inputs.map(event=>event.messageVersion),[1,2])
 const events=await h.query('router.batch-events',{conversationId:inputs[0].source.conversationId,eventIds:inputs.map(event=>event.id)})
 assert.deepEqual(events.map(event=>[event.sourceId,event.messageVersion,event.noTaskDisposition?.outcome,event.state]),
   inputs.map(event=>[event.sourceId,event.messageVersion,'handled-inline','consumed']),JSON.stringify(h.results.map(row=>row.result)))
 assert.deepEqual(h.sent.map(row=>row.replyToMessageId),['batch-answer-1','batch-answer-2'])
})

test('later steers do not repeat a known reply or skip an earlier native input',{timeout:nativeTestTimeout(45000)},async t=>{
 const collecting=Promise.withResolvers(),collect=Promise.withResolvers(),replyStarted=Promise.withResolvers(),replyRelease=Promise.withResolvers()
 t.after(()=>{collect.resolve();replyRelease.resolve()})
 let paused=false
 const seen=new Map()
 const h=await residentRouterHost(t,async request=>{
  const events=requestEnvelope(request,'Router 请求：')?.events
  const event=events?.find(item=>!seen.has(item.id))
  if(!event)return {text:'Done'}
  seen.set(event.id,event)
  if(event.source.messageId==='interrupt-first'){
   assert.deepEqual(events.map(item=>item.source.messageId),['interrupt-first'])
   replyStarted.resolve();await replyRelease.promise
  }
  return {tool:'resident_router_reply',args:{operationId:'answer-'+event.id,sourceId:event.sourceId,messageVersion:event.messageVersion,
    replyPurpose:'direct-answer',text:event.source.messageId==='interrupt-first'?'The larger exhibit is ready.'
      :event.source.messageId==='interrupt-second'?'The smaller exhibit is ready.':'The third exhibit is ready.'}}
 },{config:{globalRouter:true},strictModelDecisions:true,wrapStore:store=>({...store,async query(q){
  if(!paused&&q.kind==='router.inbox-page'&&q.lane==='foreground'){
   paused=true;collecting.resolve();await collect.promise
  }
  return store.query(q)
 }})})
 const original=channelMessage('interrupt-first'),scope=h.host.ctx.channels.identity(original).sessionId
 await h.receive(original);await collecting.promise
 await h.receive(channelMessage('interrupt-second',{messageVersion:2}))
 collect.resolve();await replyStarted.promise
 await h.receive(channelMessage('interrupt-third'))
 await eventually(()=>{
  const rows=h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION).admission.pending()
  return rows.length===2
 },'both later items remain pending in the durable business outbox before provider finishes')
 replyRelease.resolve();await h.service.whenIdle()
 const handled=[...seen.values()]
 assert.deepEqual(handled.map(e=>[e.source.messageId,e.messageVersion]),[['interrupt-first',1],['interrupt-second',2],['interrupt-third',1]])
 assert.deepEqual(h.sent.map(e=>e.replyToMessageId),['interrupt-first','interrupt-second','interrupt-third'])
 const events=await h.query('router.batch-events',{conversationId:scope,eventIds:handled.map(e=>e.id)})
 assert.deepEqual(events.map(e=>[e.sourceId,e.messageVersion,e.state,Boolean(e.sharedHold)]),handled.map(e=>[e.sourceId,e.messageVersion,'consumed',false]))
 assert.ok(events.every(event=>!event.reviewedPacketIds?.length))
})

test('independent FIFO inputs preserve order across conversations and authorizing senders',{timeout:nativeTestTimeout(45000)},async t=>{
 const collecting=Promise.withResolvers(),collect=Promise.withResolvers()
 t.after(()=>collect.resolve())
 let paused=false
 const seen=[]
 const h=await residentRouterHost(t,request=>{
  const events=requestEnvelope(request,'Router 请求：')?.events
  if(!events?.length)return {text:'Done'}
  const ids=events.map(event=>event.source.messageId)
  if(seen.some(group=>group[0]===ids[0]))return {text:'Done'}
  seen.push(ids)
  if(ids[0]==='room-b')assert.ok(!requestText(request).some(text=>text.includes('ROOM_A_ONLY_MARKER')))
  return settleMessages(events,'settle-'+ids[0])
 },{config:{globalRouter:true},strictModelDecisions:true,wrapStore:store=>({...store,async query(q){
  if(!paused&&q.kind==='router.inbox-page'&&q.lane==='foreground'){
   paused=true;collecting.resolve();await collect.promise
  }
  return store.query(q)
 }})})
 await h.receive(channelMessage('room-a-first',{text:'ROOM_A_ONLY_MARKER'}));await collecting.promise
 await h.receive(channelMessage('room-b',{conversationId:'other-room'}))
 await h.receive(channelMessage('room-a-second'))
 await h.receive(channelMessage('room-a-third',{senderId:'bob'}))
 collect.resolve();await h.service.whenIdle()
 assert.deepEqual(seen,[['room-a-first'],['room-b'],['room-a-second'],['room-a-third']])
})

test('a second channel steers with its own prompt, quote and reply destination',{timeout:nativeTestTimeout(45000)},async t=>{
 const first=Promise.withResolvers(),release=Promise.withResolvers(),second=Promise.withResolvers()
 t.after(()=>release.resolve())
 const seen=new Set()
 let priorEvent,attemptedCrossScope=false
 const h=await residentRouterHost(t,async request=>{
  const e=requestEnvelope(request,'Router 请求：')?.events?.[0]
  if(!e?.source||seen.has(e.id))return {text:'Done'}
  if(e.source.messageId==='source-a'){priorEvent=e;first.resolve();await release.promise}
  else{
    assert.equal(e.source.messageId,'source-b')
    assert.ok(!requestText(request).some(text=>text.includes('PRIVATE_SCOPE_A_MARKER')))
    if(!attemptedCrossScope){
      attemptedCrossScope=true
      return {tool:'resident_router_reply',args:{operationId:'cross-room-reply-attempt',sourceId:priorEvent.sourceId,
        messageVersion:priorEvent.messageVersion,replyPurpose:'direct-answer',text:'This must not go to the first room.'}}
    }
    second.resolve()
  }
  seen.add(e.id)
  return {tool:'resident_router_reply',args:{operationId:'reply-'+e.id,sourceId:e.sourceId,messageVersion:e.messageVersion,replyPurpose:'direct-answer',text:e.source.messageId==='source-a'?'Confirmed in the first room':'Confirmed in the second room'}}
 },{config:{globalRouter:true},strictModelDecisions:true,channelIds:['resident-fixture','second-fixture']})
 await h.receive(channelMessage('source-a',{text:'PRIVATE_SCOPE_A_MARKER'}));await first.promise
 await h.receive(channelMessage('source-b',{channelId:'second-fixture',conversationId:'second-room',text:'Question in channel B'}))
 await eventually(()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent.hasQueuedMessages(),'steer from second channel before first answer')
 release.resolve();await second.promise;await h.service.whenIdle()
 assert.deepEqual(h.sent.map(row=>[row.text,row.replyToMessageId]),[['Confirmed in the first room','source-a'],['Confirmed in the second room','source-b']])
 assert.match(JSON.stringify(h.results.find(row=>row.args.operationId==='cross-room-reply-attempt')?.result),/ROUTER_SOURCE_FORBIDDEN/)
})

test('an already buffered superseded source cannot authorize a reply at the later Pi boundary',{timeout:nativeTestTimeout(45000)},async t=>{
 const started=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const responded=new Set()
 const h=await residentRouterHost(t,async request=>{
  const e=requestEnvelope(request,'Router 请求：')?.events?.[0]
  if(!e?.source||responded.has(e.id))return {text:'Done'}
  responded.add(e.id)
  if(e.source.messageId==='version-hold'){started.resolve();await release.promise;return settleMessages([e],'finish-hold')}
  assert.equal(e.source.messageId,'revised-in-queue')
  return {tool:'resident_router_reply',args:{operationId:'reply-version-'+e.messageVersion,sourceId:e.sourceId,
    messageVersion:e.messageVersion,replyPurpose:'direct-answer',text:e.messageVersion===1?'The old version is ready.':'The new version is ready.'}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('version-hold'));await started.promise
 const {accepted}=observeNativeSteers(t,h)
 const original=channelMessage('revised-in-queue')
 await h.receive(original)
 await eventually(()=>accepted.length===1,'original source accepted by native FIFO')
 await h.receive({...original,messageVersion:2,text:'A different final request'})
 await eventually(()=>accepted.length===2,'revised source accepted after original')
 assert.deepEqual(accepted.map(item=>item.versions),[[1],[2]])
 release.resolve();await h.service.whenIdle()
 assert.match(JSON.stringify(h.results.find(row=>row.args.operationId==='reply-version-1')?.result),/ROUTER_SOURCE_(?:STALE|FORBIDDEN)/)
 assert.deepEqual(h.sent.map(row=>[row.replyToMessageId,row.text]),[['revised-in-queue','The new version is ready.']])
})

test('Web operator input steers during an ordinary turn without leaking into the external reply',{timeout:nativeTestTimeout(45000)},async t=>{
 const first=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const done=new Set()
 let operatorReplied=false
 const h=await residentRouterHost(t,async request=>{
  const e=requestEnvelope(request,'Router 请求：')?.events?.[0]
  if(e?.kind==='operator.message'){
   assert.ok(!requestText(request).some(text=>text.includes('PRIVATE_CHAT_MARKER')))
   assert.equal(e.operator.requestId,'web-steer-exact-request')
   if(!operatorReplied){operatorReplied=true;return {tool:'resident_operator_reply',args:{eventId:e.id,text:'Web only result'}}}
   if(!done.has(e.id)){done.add(e.id);return {tool:'resident_router_settle',args:{operationId:'web-steer-settle',eventIds:[e.id]}}}
  }else if(e&&!done.has(e.id)){
   done.add(e.id)
   first.resolve(e.source.conversationId);await release.promise
   return {tool:'resident_router_reply',args:{operationId:'origin-web-steer-test',sourceId:e.sourceId,messageVersion:e.messageVersion,replyPurpose:'direct-answer',text:'Channel result'}}
  }
  return {text:'Done'}
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('initial-chat',{text:'PRIVATE_CHAT_MARKER'}))
 const conversationId=await first.promise,requestId='web-steer-exact-request'
 await h.service.sendRouterOperatorMessage({conversationId,requestId,text:'Web read-only question'})
 await eventually(()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent.hasQueuedMessages(),'operator input enters native steer')
 release.resolve();await h.service.whenIdle()
 assert.equal(operatorReplied,true)
 const result=await h.service.routerOperatorRequest({conversationId,requestId})
 assert.equal(result.status,'accepted')
 assert.equal(h.results.find(row=>row.name==='resident_operator_reply')?.result.value?.result?.text,'Web only result')
 assert.equal((await h.query('router.batch-events',{conversationId,eventIds:[result.eventId]}))[0].state,'consumed')
 assert.deepEqual(h.sent.map(row=>row.text),['Channel result'])
})

test('ordinary input enters native steer during a background Router receipt',{timeout:nativeTestTimeout(45000)},async t=>{
 const started=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 const seen=new Set()
 const h=await residentRouterHost(t,async request=>{
  if(requestTools(request).includes('task_result')&&!requestTools(request).includes('resident_router_settle'))return {tool:'task_result',args:{decision:{action:'blocked',summary:'Awaiting evidence',evidence:[],limitations:[]}}}
  const e=requestEnvelope(request,'Router 请求：')?.events?.[0]
  if(!e||seen.has(e.id))return {text:'Done'}
  seen.add(e.id)
  if(e.source?.messageId==='setup-reminder')return {tool:'resident_task_plan',args:{operationId:'reminder-setup',sourceId:e.sourceId,messageVersion:e.messageVersion,dependencies:[],tasks:[{taskId:'real-background-reminder-fixture',title:'Check for the reviewer reply',objective:'Read an eventual reviewer reply',requirements:[],handoff:'Return findings only, without external messages.',nextStep:{action:'Check reviewer reply',owner:'Router',expectedAt:new Date(Date.now()+2500).toISOString(),estimated:true,waitKind:'reply'}}]}}
  if(e.kind==='router.self-check'){
    started.resolve();await release.promise
    return {tool:'resident_router_settle',args:{operationId:'fixture-background-complete',eventIds:[e.id],
     followUpDecisions:[{eventId:e.id,decision:'waiting',reason:'Reviewer reply is still missing.'}]}}
  }
  if(e.source?.messageId==='live-channel-during-check')return {tool:'resident_router_reply',args:{operationId:'fixture-foreground-complete',sourceId:e.sourceId,messageVersion:e.messageVersion,replyPurpose:'direct-answer',text:'The reply reached this room.'}}
  return {text:'Done'}
 },{config:{globalRouter:true,asyncOutcomeAssessment:true},strictModelDecisions:true})
 await h.receive(channelMessage('setup-reminder'))
 await h.service.whenIdle()
 await h.service.routerSelfCheck(Date.now()+120000)
 await started.promise
 await h.receive(channelMessage('live-channel-during-check'))
 await eventually(()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION)?.piSession?.agent.hasQueuedMessages(),'foreground queued into running background')
 assert.equal(h.sent.length,0)
 release.resolve();await h.service.whenIdle()
 assert.deepEqual(h.sent.map(row=>[row.replyToMessageId,row.text]),[['live-channel-during-check','The reply reached this room.']])
})

test('a message arriving after successful settlement starts a new writable Router turn',{timeout:nativeTestTimeout(45000)},async t=>{
 const first=Promise.withResolvers(),allowSettle=Promise.withResolvers(),settleEnded=Promise.withResolvers(),finishSdkTurn=Promise.withResolvers()
 t.after(()=>{allowSettle.resolve();finishSdkTurn.resolve()})
 let scope,plans=0,firstSettled=false,secondSettled=false
 const handled=new Set()
 const h=await residentRouterHost(t,async request=>{
  const tools=requestTools(request)
  if(tools.includes('task_result')&&!tools.includes('resident_router_settle'))
    return {tool:'task_result',args:{decision:{action:'blocked',summary:'Test complete',evidence:[],limitations:[]}}}
  const e=requestEnvelope(request,'Router 请求：')?.events?.[0]
  if(!e?.source)return {text:'Done'}
  if(handled.has(e.id)){
    if(e.source.messageId==='arrival-after-settlement'&&!secondSettled){
      secondSettled=true
      return {tool:'resident_router_settle',args:{operationId:'settle-created-second',eventIds:[e.id]}}
    }
    return {text:'Done'}
  }
  handled.add(e.id)
  if(e.source.messageId==='settled-before-arrival'){
    scope=e.source.conversationId;first.resolve();await allowSettle.promise
    return {tool:'resident_router_settle',args:{operationId:'finish-first',eventIds:[e.id],noTaskDispositions:[{eventId:e.id,outcome:'not-assigned',sourceQuote:e.source.text,reason:'Fixture read.'}]}}
  }
  assert.equal(e.source.messageId,'arrival-after-settlement')
  plans++
  return {tool:'resident_task_plan',args:{operationId:'create-after-settle',sourceId:e.sourceId,messageVersion:e.messageVersion,dependencies:[],
    tasks:[{taskId:'create-after-settle',title:'Check the new source',objective:'Inspect only the input',requirements:[],handoff:'Read and report.'}]}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('settled-before-arrival'));await first.promise
 const sdk=h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION).piSession.agent
 const unsubscribe=sdk.subscribe(async e=>{
   if(e.type==='tool_execution_end'&&e.toolName==='resident_delegate'&&!firstSettled){
     firstSettled=true;settleEnded.resolve()
     // Reproduce a busy SDK after the prior business turn already closed.
     await finishSdkTurn.promise
   }
 })
 t.after(unsubscribe)
 allowSettle.resolve();await settleEnded.promise
 await h.receive(channelMessage('arrival-after-settlement',{text:'Please investigate this new case.'}))
 try {
   // The SDK is intentionally still writable only for its old round.
   // The scheduler must leave the incoming item in its durable inbox.
   await new Promise(resolve=>setTimeout(resolve,200))
   assert.equal(Boolean(sdk.hasQueuedMessages()),false,'never steer into the concluded round')
 } finally { finishSdkTurn.resolve() }
 await h.service.whenIdle()
 const task=(await h.query('task.get',{taskId:'create-after-settle'}))
 assert.equal(task?.taskId,'create-after-settle')
 assert.equal(plans,1)
 assert.equal((await h.query('router.inbox',{conversationId:scope})).some(row=>row.source?.messageId==='arrival-after-settlement'),false)
})

for(const {restart,error,errorStatus} of [
 {restart:false,error:'__CORTEX_ERR__ model_unavailable',errorStatus:403},
 {restart:true,error:'__CORTEX_ERR__:{ "error_type": "user_budget_exceeded" }',errorStatus:422},
])test('Router pauses new deliveries until its provider recovers'+(restart?' after a quota failure and restart':''),{timeout:nativeTestTimeout(55000)},async t=>{
 const first=Promise.withResolvers(),release=Promise.withResolvers()
 t.after(()=>release.resolve())
 let healthy=false,failures=0,probes=0,checks=[],recoveryPacketIds
 const handled=[]
 const h=await residentRouterHost(t,request=>{
   if(requestText(request).includes('Reply OK.')){
     assert.deepEqual(requestTools(request),[])
     probes++
     return healthy?{text:'OK'}:{error,errorStatus}
   }
   const events=requestEnvelope(request,'Router 请求：')?.events
   if(!events?.length||request.messages?.at(-1)?.role==='tool')return {text:'Done'}
   if(!healthy){
     failures++
     first.resolve()
     return release.promise.then(()=>({error,errorStatus}))
   }
   handled.push(...events.map(e=>e.source?.messageId))
   return {tool:'resident_router_settle',args:{operationId:'outage-recovery-'+events[0].id,eventIds:events.map(e=>e.id),
     noTaskDispositions:events.map(e=>({eventId:e.id,outcome:'not-assigned',sourceQuote:e.source.text,reason:'Fixture read'}))}}
 },{config:{globalRouter:true},strictModelDecisions:true,wrapStore:raw=>new Proxy({...raw},{get(target,key){
   const value=Reflect.get(target,key)
   if(key==='query'||key==='command')return args=>{
     if(['router.self-check.tick','router.outcome-gaps.observe','router.outcome-inspection','task.inspect'].includes(args.kind))checks.push(args.kind)
     return value.call(target,args)
   }
   return typeof value==='function'?value.bind(target):value
 }})})
 const original=channelMessage('outage-first')
 const scope=h.host.ctx.channels.identity(original).sessionId
 await h.receive(original)
 await first.promise
 if(restart){
   const {actor,accepted}=observeNativeSteers(t,h)
   await h.receive(channelMessage('outage-second'))
   await h.receive(channelMessage('outage-third'))
   await eventually(()=>accepted.length===2,'both following messages were buffered by native Pi')
   assert.deepEqual(accepted.map(item=>item.names),[['outage-second'],['outage-third']])
   assert.ok(accepted.every(item=>actor.admission.status(item.packetId)==='pending'))
   recoveryPacketIds=accepted.map(item=>item.packetId)
 }
 release.resolve()
 await h.service.whenIdle()
 const checksBeforePause=checks.length
 if(restart)await h.restart({wait:true,restoreIdleRouters:true})
 await h.service.routerSelfCheck(Date.now()+120000)
 assert.equal(checks.length,checksBeforePause,'no inspection or self-check while paused')
 if(!restart){
   await h.receive(channelMessage('outage-second'))
   await h.receive(channelMessage('outage-third'))
 }
 await h.service.whenIdle()
 const pending=await h.query('router.inbox',{conversationId:scope})
 assert.equal(pending.length,3)
 const entries=()=>h.host.ctx.agents.get(GLOBAL_ROUTER_SESSION).piSession.sessionManager.getEntries()
 const admissions=id=>entries().filter(entry=>entry.type==='custom_message'&&entry.customType==='night.business-input'
   &&entry.details?.source?.kind==='conversation-router'&&entry.details.source.eventIds.includes(id)).length
 assert.deepEqual(pending.map(row=>admissions(row.id)),[1,0,0])
 assert.equal(failures,1)
 await eventually(()=>probes===1,'one failed non-business probe')
 assert.deepEqual(pending.map(row=>admissions(row.id)),[1,0,0])
 healthy=true
 await eventually(async()=>await h.query('router.inbox-count',{conversationId:scope})===0,'original and queued inputs processed after recovery')
 await h.service.whenIdle()
 assert.equal(probes,2)
 assert.deepEqual(handled,['outage-first','outage-second','outage-third'])
 assert.deepEqual(pending.map(row=>admissions(row.id)),[1,1,1])
 if(recoveryPacketIds)assert.deepEqual(entries().filter(entry=>recoveryPacketIds.includes(entry.details?.packetId))
   .map(entry=>entry.details.packetId),recoveryPacketIds)
})

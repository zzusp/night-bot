import assert from 'node:assert/strict'
import test from 'node:test'
import {createHash} from 'node:crypto'
import {createRouterRecoveryProof,failedRouterPacket,noEffectRouterPacket,receiptedOtherTaskContinuation,settledSelfCheckPacket} from '../src/channels/router-held-proof.js'
import {GLOBAL_ROUTER_SCOPE,GLOBAL_ROUTER_SESSION,residentOperationId} from '../src/channels/router-identity.js'

const scope={conversationId:'test',generation:1,eventId:'event',packetId:'packet'}
const entry=(message)=>({type:'message',message})
const tool=(id,name)=>({type:'toolCall',id,name,arguments:{}})
const ask=(...content)=>entry({role:'assistant',stopReason:'toolUse',content})
const result=(toolCallId,toolName,isError=false)=>entry({role:'toolResult',toolCallId,toolName,isError})
const native=(...body)=>({entries:[
  {id:'input',type:'custom_message',customType:'night.business-input',details:{packetId:'packet',source:{kind:'conversation-router',conversationId:'test',generation:1,eventIds:['event']}}},
  ...body],audit:[{domain:'admission',kind:'admitted',payload:{id:'packet',entryId:'input'}}]})

test('self-check yield proof distinguishes read-only, fully receipted and ambiguous effects',()=>{
 const read=tool('read','communication_guidance_read'),review=tool('effect','resident_self_check_review')
 const accepted=result(review.id,review.name)
 assert.equal(noEffectRouterPacket(native(ask(read),result(read.id,read.name)),scope),'packet')
 assert.equal(noEffectRouterPacket(native(ask(review),accepted),scope),undefined)
 assert.equal(settledSelfCheckPacket(native(ask(review,read),result(read.id,read.name),accepted,
   entry({role:'assistant',stopReason:'aborted',content:[tool('unstarted','resident_task_plan')]})),scope),'packet')
 for(const records of [[ask(review)],[ask(review),result(review.id,review.name,true)],
   [ask(review),result(review.id,'resident_task_plan')],[ask(review),accepted,accepted],
   [ask(review),accepted,ask(tool('maybe','resident_router_reply'))],
   [ask(review),accepted,{type:'custom',customType:'night.audit',data:{domain:'job'}}]]){
   assert.equal(settledSelfCheckPacket(native(...records),scope),undefined)
 }
})

test('a confirmed action may yield without assigning it to one receipt in the coalesced batch',()=>{
 const resume={...tool('resume','resident_task_action'),arguments:{taskId:'shared',kind:'resume',operationId:'resume-shared'}}
 const evaluation={...tool('evaluate','resident_dependency_evaluate'),arguments:{dependencyId:'edge',completionEventId:'task-completion',operationId:'evaluate-edge'}}
 const aborted=entry({role:'assistant',stopReason:'aborted',content:[]})
 const journal=native(ask(resume,evaluation),result(resume.id,resume.name),result(evaluation.id,evaluation.name),aborted)
 journal.entries[0].details.source.eventIds=['event','other']
 for(const eventId of ['event','other'])assert.equal(settledSelfCheckPacket(journal,{...scope,eventId}),'packet')
 journal.entries.splice(3,1)
 assert.equal(settledSelfCheckPacket(journal,scope),undefined)
})

for(const control of [false,true])test('a single completed outcome can be requeued after a receipted continuation of other work: '+(control?'Control':'retained historic'),()=>{
 const taskAction={sameGoal:true,operationId:'continue-parent'}
 const action={...tool('other',control?'resident_delegate':'resident_task_action'),
  arguments:{taskId:'parent',kind:'reopen',...control?{taskAction}:taskAction}}
 const operationId=residentOperationId(scope.conversationId,'canonical-task-input')
 const wakeId='wake:router-action:'+operationId,accepted=result(action.id,action.name)
 accepted.message.details={nativeResult:{value:{result:{task:{taskId:'parent'},wakeId}}}}
 const journal=(...body)=>({...native(...body),header:{id:GLOBAL_ROUTER_SESSION,conversationId:GLOBAL_ROUTER_SCOPE,generation:1,runtimeOwner:'conversation-router'}})
 assert.deepEqual(receiptedOtherTaskContinuation(journal(ask(action),accepted),scope,'child'),
   {taskId:'parent',operationId,wakeId})
 assert.equal(receiptedOtherTaskContinuation(journal(ask(action),accepted),scope,'parent'),undefined)
 for(const body of [[ask(action)],[ask(action),result(action.id,action.name)],[ask(action),accepted,ask(tool('unpaired','resident_router_reply'))]])
   assert.equal(receiptedOtherTaskContinuation(journal(...body),scope,'child'),undefined)
 const multiple=journal(ask(action),accepted)
 multiple.entries[0].details.source.eventIds.push('sibling')
 assert.equal(receiptedOtherTaskContinuation(multiple,scope,'child'),undefined)
})

test('read-only task candidates and receipted historical decisions do not falsely hold a yielded review',()=>{
 const search=tool('search','resident_task_lookup_context'),decision=tool('decision','resident_historical_review_record')
 assert.equal(noEffectRouterPacket(native(ask(search),result(search.id,search.name)),scope),'packet')
 assert.equal(settledSelfCheckPacket(native(ask(search,decision),result(search.id,search.name),result(decision.id,decision.name)),scope),'packet')
 assert.equal(settledSelfCheckPacket(native(ask(search,decision),result(search.id,search.name)),scope),undefined)
 assert.equal(settledSelfCheckPacket(native(ask(search,decision),result(search.id,search.name),result(decision.id,decision.name,true)),scope),undefined)
})
test('native discovery remains read-only, but discovering a write does not authorize replay of that write',()=>{
 const search=tool('discover','tool_search'), read=tool('read','resident_source_query'), write=tool('send','resident_router_reply')
 const reads=[ask(search),result(search.id,search.name),ask(read),result(read.id,read.name)]
 assert.equal(noEffectRouterPacket(native(...reads,entry({role:'assistant',stopReason:'error',content:[]})),scope),'packet')
 assert.equal(noEffectRouterPacket(native(...reads,ask(write),result(write.id,write.name,true)),scope),undefined)
 assert.equal(noEffectRouterPacket(native(...reads,ask(write),result(write.id,write.name)),scope),undefined)
 assert.equal(noEffectRouterPacket(native(...reads),{...scope,packetId:'other-packet'}),undefined)
})
test('only a committed exact not-started proof clears a rejected potentially mutating call',()=>{
 const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
 const send=tool('rejected','resident_router_reply')
 const assistant={id:'assistant',...ask(send)}
 const rejected=entry({role:'toolResult',toolCallId:send.id,toolName:send.name,isError:true,content:[{type:'text',text:'Rejected before sending'}]})
 const proof={type:'custom',customType:'night.audit',data:{domain:'router-tool',kind:'not-started',payload:{
  version:1,sessionId:'router',packetId:scope.packetId,assistantEntryId:assistant.id,callId:send.id,toolName:send.name,
  argsHash:hash(send.arguments),contentHash:hash(rejected.message.content),stage:'router-guard'}}}
 const snapshot=(...records)=>({...native(assistant,...records),header:{id:'router'}})
 assert.equal(noEffectRouterPacket(snapshot(proof,rejected),scope),'packet')
 for(const records of [[rejected],[rejected,proof],[proof],[proof,proof,rejected],[proof,{...rejected,message:{...rejected.message,isError:false}}],
  [proof,{...rejected,message:{...rejected.message,content:[]}}],[proof,rejected,result(send.id,send.name)],
  [proof,rejected,{type:'custom',customType:'night.audit',data:{domain:'job'}}]]){
   assert.equal(noEffectRouterPacket(snapshot(...records),scope),undefined)
 }
})
test('completed native memory read does not hold an otherwise untouched Router turn',()=>{
 const read={...tool('memory','read'),arguments:{path:'memory/categories/reference/entries/example.md'}}
 const readResult=entry({...result(read.id,read.name).message,details:{nativeResult:{value:{kind:'night-router-memory-file'}}}})
 assert.equal(noEffectRouterPacket(native(ask(read),readResult),scope),'packet')
 for(const entries of [[ask(read)],[ask(read),result(read.id,read.name)],
   [ask(read),entry({...readResult.message,isError:true})],
   [ask(read),entry({...readResult.message,toolName:'write'})],
   [ask(read),readResult,readResult],
   [ask(read,{...tool('write','write'),arguments:read.arguments}),readResult,result('write','write')]]){
   assert.equal(noEffectRouterPacket(native(...entries),scope),undefined)
 }
})

test('only the exact stale reminder no-dispatch receipt proves an admitted review had no effect',()=>{
 const review={...tool('effect','resident_self_check_review'),arguments:{eventId:'event',taskIds:['task']}}
 const receipt={status:'stale-task-reminder',eventId:'event',taskId:'task',readOnly:true}
 const toolResult=(value,isError=false)=>entry({...result(review.id,review.name,isError).message,details:{nativeResult:{value}}})
 const options={staleReminderTaskId:'task'}
 assert.equal(noEffectRouterPacket(native(ask(review),toolResult(receipt)),scope,options),'packet')
 assert.equal(noEffectRouterPacket(native(ask(review),toolResult(receipt)),scope),undefined)
 for(const records of [
  [ask(review),toolResult({...receipt,status:'pending'})],
  [ask(review),toolResult({...receipt,eventId:'other'})],
  [ask(review),toolResult({...receipt,taskId:'other'})],
  [ask(review),toolResult(receipt,true)],
  [ask(review),toolResult(receipt),ask(tool('unknown','resident_router_reply'))],
  [ask(review),toolResult(receipt),{type:'custom',customType:'night.audit',data:{domain:'job'}}],
 ]){
  assert.equal(noEffectRouterPacket(native(...records),scope,options),undefined)
 }
 const mixed=native(ask(review),toolResult(receipt))
 mixed.entries[0].details.source.eventIds.push('other')
 assert.equal(noEffectRouterPacket(mixed,scope,options),undefined)
})

test('foreground preemption can defer a read-only reminder with an undispatched terminal tool draft',()=>{
 const read=tool('query','resident_task_lookup_context'),write=tool('planned','resident_task_plan')
 const reads=[ask(read),result(read.id,read.name)]
 const aborted=entry({role:'assistant',stopReason:'aborted',content:[write]})
 assert.equal(noEffectRouterPacket(native(...reads,aborted),scope),'packet')
 assert.equal(settledSelfCheckPacket(native(...reads,aborted),scope),undefined)
 const system=entry({role:'system',content:'The foreground turn interrupted this run'})
 assert.equal(noEffectRouterPacket(native(...reads,aborted,system),scope),'packet')
 assert.equal(noEffectRouterPacket(native(...reads,ask(write),aborted,system),scope),undefined)
 for(const entries of [[...reads,ask(write),aborted],[...reads,aborted,result(write.id,write.name)],
   [...reads,aborted,{type:'custom',customType:'night.audit',data:{domain:'job'}}]]){
   assert.equal(noEffectRouterPacket(native(...entries),scope),undefined)
 }
})

test('only receipted Control dispositions may yield a self-check turn',()=>{
 for(const kind of ['close','delivered','follow-up','dependency','note']){
  const call={...tool('control','resident_delegate'),arguments:{taskId:'task',kind}}
  assert.equal(settledSelfCheckPacket(native(ask(call)),scope),undefined)
  assert.equal(settledSelfCheckPacket(native(ask(call),result(call.id,call.name)),scope),kind==='note'?undefined:'packet')
 }
})

test('only the direct lookup variant is observational during Router recovery',()=>{
 const direct={...tool('direct','resident_lookup'),arguments:{taskId:'existing'}}
 const durable={...tool('durable','resident_lookup'),arguments:{background:{operationId:'track',sourceId:'source',messageVersion:1,taskIds:['existing']}}}
 assert.equal(noEffectRouterPacket(native(ask(direct),result(direct.id,direct.name)),scope),'packet')
 const exact={...tool('exact','resident_lookup'),arguments:{taskRecord:{taskId:'existing',detail:'full'}}}
 assert.equal(noEffectRouterPacket(native(ask(exact),result(exact.id,exact.name)),scope),'packet')
 assert.equal(noEffectRouterPacket(native(ask(durable)),scope),undefined)
 assert.equal(noEffectRouterPacket(native(ask(durable),result(durable.id,durable.name)),scope),undefined)
 assert.equal(settledSelfCheckPacket(native(ask(durable),result(durable.id,durable.name)),scope),undefined)
})

test('incremental recovery keeps exact packet boundaries and replaces the old epoch',async()=>{
 const index=createRouterRecoveryProof(),noop=async()=>{}
 const j=native(entry({role:'assistant',stopReason:'aborted',content:[]}))
 const foreign={...j.entries[0],id:'next',details:{packetId:'next',source:{...j.entries[0].details.source,conversationId:'other'}}}
 const cut={epoch:'a',count:j.entries.length,last:'end-a'}
 let proof=await index.append({...j,offset:0,cut},noop)
 assert.equal(failedRouterPacket(proof,scope,{includeAborted:true}),true)
 assert.equal(noEffectRouterPacket(proof,scope),'packet')
 proof=await index.append({offset:cut.count,cut:{epoch:'a',count:cut.count+2,last:'end-b'},entries:[foreign,ask(tool('send','resident_router_reply'))],audit:[]},noop)
 assert.equal(noEffectRouterPacket(proof,scope),'packet')
 assert.equal(noEffectRouterPacket(proof,{...scope,conversationId:'other'}),undefined)
 proof=await index.append({offset:0,cut:{epoch:'b',count:2,last:'again'},entries:j.entries,audit:[j.audit[0],j.audit[0]]},noop)
 assert.equal(noEffectRouterPacket(proof,scope),undefined)
 proof=await index.append({offset:0,cut:{epoch:'c',count:1,last:'new'},entries:[foreign],audit:[]},noop)
 assert.equal(noEffectRouterPacket(proof,scope),undefined)
})

test('matching successful batched Control lookups have no pending external effect',()=>{
 const read={...tool('control-read','resident_delegate'),arguments:{kind:'lookup',lookup:{batch:[{sourceRecord:{sourceId:'source'}},{taskSearch:{query:'related'}}]}}}
 const ok=result(read.id,read.name)
 assert.equal(noEffectRouterPacket(native(ask(read),ok),scope),'packet')
 for(const suffix of [[],[result(read.id,read.name,true)],[result('different',read.name)],[result(read.id,'resident_router_reply')],[ok,ok]])
   assert.equal(noEffectRouterPacket(native(ask(read),...suffix),scope),undefined)
 const write={...read,arguments:{kind:'supplement',taskId:'original'}}
 assert.equal(noEffectRouterPacket(native(ask(write),ok),scope),undefined)
})

test('an old shared hold can resume after an admitted next input proves a read-only turn was left',async()=>{
 const j=native(),read={...tool('lookup','resident_delegate'),arguments:{kind:'lookup',lookup:{batch:[{sourceRecord:{sourceId:'source'}},{taskSearch:{query:'follow up'}}]}}}
 const ok=result(read.id,read.name),next={...j.entries[0],id:'next-entry',details:{...j.entries[0].details,packetId:'next-packet'}}
 const admitted={domain:'admission',kind:'admitted',payload:{id:'next-packet',entryId:'next-entry'}}
 const proof=(entries,audit)=>createRouterRecoveryProof().append({entries,audit,offset:0,cut:{epoch:'test',count:entries.length}},async()=>{})
 const check=async(entries,audit)=>noEffectRouterPacket(await proof(entries,audit),scope,{requireSteeredControlRead:true})
 assert.equal(await check([...j.entries,ask(read),ok,next],[...j.audit,admitted]),'packet')
 assert.equal(await check([...j.entries,ask(read),ok,next],j.audit),undefined)
 assert.equal(await check([...j.entries,ask(read),ok],j.audit),undefined)
 assert.equal(await check([...j.entries,ask(read,tool('change','resident_router_reply')),ok,next],[...j.audit,admitted]),undefined)
 assert.equal(await check([...j.entries,ask(read),ok,next],[...j.audit,admitted,admitted]),undefined)
})

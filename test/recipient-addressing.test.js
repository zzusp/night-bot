import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {MarkdownMemoryStore} from '../src/memory/store.js'
import {channelMessage,residentRouterHost,requestEnvelope,requestText,requestTools} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {buildMemoryContext,hash} from '../src/memory/format.js'
import {memoryScope} from '../src/memory/scope.js'
import {recipientAddressingMemory} from '../src/memory/recipient-addressing.js'

test('shared addressing memory returns only the verified display name and falls back on conflicting hints',async t=>{
 const root=await mkdtemp(join(tmpdir(),'night-addressing-')),store=new MarkdownMemoryStore(root)
 t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
 const scope=memoryScope({actorId:'fixture'})
 const remember=(key,indexSummary,actorId,text=indexSummary,topic='人员')=>store.remember(scope,{
  topic,key,title:'人员日常称呼',indexSummary,text,expectedRevision:0,source:{sessionId:'fixture',messageId:key},
  ...(actorId?{context:buildMemoryContext(undefined,{actor:hash(actorId)})}:{}),
 })
 const chen={actorId:'chen-one',senderName:'陈晨'},homonym={actorId:'chen-two',senderName:'陈晨'},zhao={actorId:'zhao',senderName:'赵晨'}
 await remember('names','陈晨常称为小陈；赵晨称为晨哥或大晨哥，并负责示例项目。',chen.actorId)
 assert.deepEqual(await recipientAddressingMemory(store,[chen,homonym,zhao]),[{actorId:'chen-one',name:'陈晨',evidence:'陈晨常称为小陈'}])
 await remember('legacy','陈晨常称为小陈；赵晨称为晨哥。')
 assert.deepEqual(await recipientAddressingMemory(store,[homonym,zhao]),[])
 await remember('stale','周安常称为小周','zhou','周安的称呼未确认。')
 assert.deepEqual(await recipientAddressingMemory(store,[{actorId:'zhou',senderName:'周安'}]),[])
 await remember('conflict','陈晨常称为陈姐',chen.actorId)
 assert.deepEqual(await recipientAddressingMemory(store,[chen]),[])
 await remember('explicit-alias','赵晨希望以后称呼他为小赵。',zhao.actorId,undefined,'people')
 assert.deepEqual(await recipientAddressingMemory(store,[zhao]),[{actorId:'zhao',name:'赵晨',evidence:'赵晨希望以后称呼他为小赵'}])
 assert.deepEqual(await recipientAddressingMemory(undefined,[chen]),[])
})

test('Router inbox identity lookup carries wording evidence without sending', {timeout:nativeTestTimeout(45000)},async t=>{
 let received
 const h=await residentRouterHost(t,body=>{
  const event=requestEnvelope(body,'Router 请求：')?.events[0]
  if(!event?.source)return {text:'Done'}
  const last=body.messages.at(-1),tool=last.role==='tool'
     ?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
  if(tool==='resident_router_settle')return {text:'Done'}
  if(tool==='resident_lookup'){
   received=JSON.parse(last.content).result.inbox
   return {tool:'resident_router_settle',args:{operationId:'settle-addressing-lookup',eventIds:[event.id],
    noTaskDispositions:[{eventId:event.id,sourceQuote:event.source.text,outcome:'context-only',reason:'Recorded fixture context.'}]}}
  }
  return {tool:'resident_lookup',args:{inbox:{sourceId:event.sourceId,messageVersion:event.messageVersion}}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 const message=channelMessage('addressing-source',{senderName:'陈晨'}), actorId=h.host.ctx.channels.identity(message).principal
 await h.host.ctx.memory.store.remember(memoryScope({actorId:'fixture'}),{
  topic:'人员',key:'names',title:'人员日常称呼',text:'陈晨常称为小陈；赵晨称为晨哥。',indexSummary:'陈晨常称为小陈；赵晨称为晨哥。',expectedRevision:0,
  source:{sessionId:'fixture',messageId:'saved-names'},context:buildMemoryContext(undefined,{actor:hash(actorId)}),
 })
 await h.receive(message);await h.service.whenIdle()
 assert.equal(received?.source?.senderName,'陈晨')
 assert.deepEqual(received.addressingMemory,[{actorId,name:'陈晨',evidence:'陈晨常称为小陈'}])
 assert.equal(h.sent.length,0)
})

test('Router can see actor-bound wording evidence when preparing direct task outcome', {timeout:nativeTestTimeout(45000)},async t=>{
 const message=channelMessage('addressing-outcome',{senderName:'陈晨',text:'核对任务结果。'})
 let outcomeAddressing
 const h=await residentRouterHost(t,body=>{
  const last=body.messages.at(-1),tool=last.role==='tool'
     ?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
  if(requestTools(body).includes('task_result'))return tool==='task_result'?{text:'Done'}:
   {tool:'task_result',args:{decision:{action:'complete',summary:'核对通过。',evidence:['核对记录一致。'],limitations:[]}}}
  const events=requestEnvelope(body,'Router 请求：')?.events??[]
  const event=events.find(row=>row.source)||events.find(row=>row.kind==='task.completed')||events[0]
  if(!event||tool==='resident_router_settle')return {text:'Done'}
  const settle={tool:'resident_router_settle',args:{operationId:'addressing-settle:'+event.id,eventIds:events.map(row=>row.id)}}
  if(event.kind==='task.completed'){
   const line=requestText(body).flatMap(x=>x.split('\n')).find(x=>x.startsWith('{"asOf":')&&x.includes('"taskOutcomeReplies"'))
   outcomeAddressing=line&&JSON.parse(line).addressingMemory
   settle.args.noReplyOutcomeEventIds=events.filter(row=>row.trackOutcome).map(row=>row.id)
   return settle
  }
  if(event.source&&tool!=='resident_task_plan')return {tool:'resident_task_plan',args:{
   operationId:'addressing-outcome-plan',sourceId:event.sourceId,messageVersion:event.messageVersion,dependencies:[],
   tasks:[{taskId:'addressing-outcome',title:'核对任务结果',objective:'核对已知结果',requirements:[],handoff:'核对结果。'}],
  }}
  return settle
 },{config:{globalRouter:true},strictModelDecisions:true})
 const actorId=h.host.ctx.channels.identity(message).principal
 await h.host.ctx.memory.store.remember(memoryScope({actorId:'fixture'}),{
  topic:'人员',key:'result-target',indexSummary:'陈晨常称为小陈。',text:'陈晨常称为小陈。',expectedRevision:0,
  source:{sessionId:'fixture',messageId:'saved-names'},context:buildMemoryContext(undefined,{actor:hash(actorId)}),
 })
 await h.receive(message);await h.service.whenIdle()
 assert.deepEqual(outcomeAddressing,[{actorId,name:'陈晨',evidence:'陈晨常称为小陈'}])
 assert.equal(h.sent.length,0)
})

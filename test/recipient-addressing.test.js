import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {MarkdownMemoryStore} from '../src/memory/store.js'
import {channelMessage,residentRouterHost,requestEnvelope} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {memoryScope} from '../src/memory/scope.js'
import {recipientAddressingMemory} from '../src/memory/recipient-addressing.js'

test('shared addressing memory returns only the verified display name and falls back on conflicting hints',async t=>{
 const root=await mkdtemp(join(tmpdir(),'night-addressing-')),store=new MarkdownMemoryStore(root)
 t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
 const scope=memoryScope({actorId:'fixture'})
 const remember=(key,indexSummary,text=indexSummary)=>store.remember(scope,{
  topic:'人员',key,title:'人员日常称呼',indexSummary,text,expectedRevision:0,source:{sessionId:'fixture',messageId:key},
 })
 await remember('names','陈晨常称为小陈；赵晨称为晨哥或大晨哥，并负责示例项目。')
 assert.deepEqual(await recipientAddressingMemory(store,['陈晨']),[{name:'陈晨',evidence:'陈晨常称为小陈'}])
 assert.deepEqual(await recipientAddressingMemory(store,['赵晨','李晨','晨']),[{name:'赵晨',evidence:'赵晨称为晨哥或大晨哥'}])
 await remember('stale','周安常称为小周','周安的称呼未确认。')
 assert.deepEqual(await recipientAddressingMemory(store,['周安']),[])
 await remember('conflict','陈晨常称为陈姐')
 assert.deepEqual(await recipientAddressingMemory(store,['陈晨']),[])
 assert.deepEqual(await recipientAddressingMemory(undefined,['陈晨']),[])
})

test('Router inbox identity lookup carries wording evidence without sending', {timeout:nativeTestTimeout(45000)},async t=>{
 let received
 const h=await residentRouterHost(t,body=>{
  const event=requestEnvelope(body,'Router 请求：')?.events[0]
  if(!event?.source)return {text:'Done'}
  const last=body.messages.at(-1),tool=last.role==='tool'
     ?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
  if(tool==='resident_router_settle')return {text:'Done'}
  if(tool==='resident_inbox_query'){
   received=JSON.parse(last.content)
   return {tool:'resident_router_settle',args:{operationId:'settle-addressing-lookup',eventIds:[event.id],
    noTaskDispositions:[{eventId:event.id,sourceQuote:event.source.text,outcome:'context-only',reason:'Recorded fixture context.'}]}}
  }
  return {tool:'resident_inbox_query',args:{sourceId:event.sourceId,messageVersion:event.messageVersion}}
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.host.ctx.memory.store.remember(memoryScope({actorId:'fixture'}),{
  topic:'人员',key:'names',title:'人员日常称呼',text:'陈晨常称为小陈；赵晨称为晨哥。',indexSummary:'陈晨常称为小陈；赵晨称为晨哥。',expectedRevision:0,
  source:{sessionId:'fixture',messageId:'saved-names'},
 })
 await h.receive(channelMessage('addressing-source',{senderName:'陈晨'}));await h.service.whenIdle()
 assert.equal(received?.source?.senderName,'陈晨')
 assert.deepEqual(received.addressingMemory,[{name:'陈晨',evidence:'陈晨常称为小陈'}])
 assert.equal(h.sent.length,0)
})

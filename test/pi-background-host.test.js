import test from 'node:test'
import assert from 'node:assert/strict'
import {SettingsManager} from '@earendil-works/pi-coding-agent'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'
import {officialConversationContextBudget} from '../src/runtime/pi-official-settings.js'

test('Router processes new channel input while native background compaction is unfinished',{timeout:nativeTestTimeout(60000)},async t=>{
 const summary=Promise.withResolvers(),inMemory=SettingsManager.inMemory
 t.mock.method(SettingsManager,'inMemory',function(settings,...options){
  const overrides=settings?.compaction?.modelOverrides
  return inMemory.call(this,overrides?.['fixture/m']?{...settings,compaction:{...settings.compaction,modelOverrides:{...overrides,'fixture/m':{...overrides['fixture/m'],keepRecentTokens:200}}}}:settings,...options)
 })
 let summaries=0,settles=0
 const h=await residentRouterHost(t,async body=>{
  if(!requestTools(body).includes('resident_router_settle')){
   if(!JSON.stringify(body.messages).includes('NIGHT_ROLE_SUMMARY=router'))return {text:'No further action'}
   summaries++
   await summary.promise
   return {text:'Synthetic summary of already-settled events.'}
  }
  if(body.messages.at(-1)?.role==='tool')return {text:'Settled'}
  const input=requestEnvelope(body,'Router 请求：')
  settles++
  return {tool:'resident_router_settle',args:{eventIds:input.events.map(event=>event.id),operationId:'idle-summary:'+input.events.map(event=>event.id).join(',')}}
 },{config:{globalRouter:true},hostOptions:{hostConfig:config=>{config.providers.fixture.models[0].contextWindow=131072;return config}}})
 const phases=[]
 h.host.ctx.on('night/agent-observation',(_actor,record)=>{if(record.summary?.phase)phases.push(record.summary.phase)})
 const first=channelMessage('idle-summary-0',{text:'First source '+ 'fixture evidence '.repeat(500)}),conversationId=h.host.ctx.channels.identity(first).sessionId
 await h.receive(first);await h.service.whenIdle()
 const sessionId=(await h.query('router.get',{conversationId})).activeSessionId,session=h.host.ctx.agents.get(sessionId).piSession
 const {backgroundTokens,foregroundTokens}=officialConversationContextBudget(session.model)
 let tokens=Math.floor((backgroundTokens+foregroundTokens)/2)
 t.mock.method(session,'getContextUsage',()=>({tokens}))
 const native=()=>h.host.ctx.sessionPersistence.readNative(sessionId,{requireComplete:true})
 try{
  await h.receive(channelMessage('idle-summary-1',{text:'Second source '+ 'more evidence '.repeat(500)}));await h.service.whenIdle()
  await eventually(()=>summaries===1,'native idle background summary request')
  await h.receive(channelMessage('idle-summary-2'));await h.service.whenIdle()
  assert.equal((await h.query('router.get',{conversationId})).cursor,3)
  assert.ok(!(await native()).entries.some(entry=>entry.type==='compaction'))
 }finally{tokens=0;summary.resolve()}
 await eventually(()=>phases.includes('background-compaction-adopted'),'native background summary adoption')
 assert.ok((await native()).entries.some(entry=>entry.type==='compaction'))
 assert.ok(!phases.includes('foreground-compaction'))
 const count=settles
 await h.restart({restoreIdleRouters:true,waitForRouter:true});await h.service.whenIdle()
 await h.receive(first);await h.service.whenIdle()
 assert.equal(settles,count,'cold duplicate does not repeat the Router action')
 assert.equal((await h.query('router.get',{conversationId})).activeSessionId,sessionId)
 assert.equal(summaries,1)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,requestTools,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const latestTool=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(row=>row.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const settle=(events,extra={})=>call('resident_router_settle',{eventIds:events.map(e=>e.id),operationId:'settle:'+events.map(e=>e.id).join(','),...extra})

for(const finish of ['ready','external'])test('same-goal continuation retains conditional reporting until '+finish,{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='conditional-reporting'
 const condition='准备好或确实需要我介入才说。'
 const final=finish==='ready'?'两个格式都已通过。':'格式 B 需要你提供验收样本。'
 let origin,rounds=0,reported=false,pageStage=0
 const h=await residentRouterHost(t,async body=>{
  const texts=requestText(body).join('\n'),last=latestTool(body)
  if(requestTools(body).includes('task_result')){
   if(last==='task_result')return {text:'Done'}
   rounds++
   return call('task_result',{decision:{action:'complete',summary:rounds<3?'只完成格式 A。':final,evidence:[],limitations:[]}})
  }
  const envelope=requestEnvelope(body,'Router 请求：'),events=envelope?.events
  if(!events||last==='resident_router_settle')return {text:'Done'}
  const fresh=events.find(row=>row.source)
  if(fresh?.source.messageId==='original'){
   if(last==='resident_task_plan')return settle(events)
   origin=fresh
   return call('resident_task_plan',{operationId:'plan',sourceId:fresh.sourceId,messageVersion:fresh.messageVersion,tasks:[{taskId,title:'验收格式',objective:'验收格式 A 和 B',requirements:['格式 A、B'],handoff:'验收格式 A 和 B。'}],dependencies:[]})
  }
  const reopen=async(source,operationId,handoff)=>{
   const task=await h.query('task.get',{taskId})
   return call('resident_task_action',{operationId,taskId,kind:'reopen',sameGoal:true,
    ...(source?{sourceId:source.sourceId,messageVersion:source.messageVersion,handoff}:{}),
    expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision})
  }
  if(fresh?.source.messageId==='condition')return last==='resident_task_action'?settle(events):reopen(fresh,'conditional-handoff','继续原目标，准备好或确实需要用户介入才通知。')
  if(fresh?.source.messageId==='progress'){
   if(last==='resident_router_reply')return settle(events)
   return call('resident_router_reply',{operationId:'direct-progress',sourceId:fresh.sourceId,messageVersion:fresh.messageVersion,text:'格式 A 已验。'})
  }
  if(last==='resident_task_action')return settle(events)
  const result=events.find(row=>row.kind==='task.completed')
  if(!result)return settle(events)
  if(rounds===1)return settle(events,{noReplyOutcomeEventIds:[result.id]})
  assert.match(texts,/同一目标的重开或自检续办不取消它/)
  const scoped=texts.split('\n').filter(line=>line.startsWith('{')).map(line=>{try{return JSON.parse(line)}catch{return null}}).findLast(value=>value?.taskOutcomeQuestions)
  assert.ok(scoped?.taskOutcomeQuestions?.some(item=>item.updates?.some(update=>update.text===condition)),'Router receives the original accepted reporting condition')
  if(rounds===2)return reopen(null,'continue-from-outcome')
  if(pageStage===0){
   pageStage++
   return call('resident_task_query',{detail:'outcome-sources',outcomeEventId:'another-outcome'})
  }
  if(last==='resident_task_query'&&pageStage===1){
   assert.match(body.messages.at(-1).content,/ROUTER_TASK_FORBIDDEN/)
   pageStage++
   return call('resident_task_query',{detail:'outcome-sources',outcomeEventId:result.taskEventId,offset:0,limit:1})
  }
  if(last==='resident_task_query'&&pageStage===2){
   const page=JSON.parse(body.messages.at(-1).content)
   assert.equal(page.outcomeEventId,result.taskEventId)
   assert.equal(page.items[0].text,condition)
   assert.equal(page.nextOffset,null)
   pageStage++
  }
  if(last==='resident_router_reply'){reported=true;return settle(events)}
  return call('resident_router_reply',{operationId:'closing',sourceId:origin.sourceId,messageVersion:origin.messageVersion,outcomeEventId:result.taskEventId,text:final})
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('original',{text:'验收格式 A 和 B。'}))
 await h.service.whenIdle()
 assert.equal(rounds,1)
 await h.receive(channelMessage('progress',{text:'进度怎么样？'}))
 await h.service.whenIdle()
 assert.deepEqual(h.sent.map(row=>row.text),['格式 A 已验。'])
 await h.receive(channelMessage('condition',{text:condition}))
 await eventually(()=>reported,'conditional reporting sends only once the result is ready or truly blocked')
 await h.service.whenIdle()
 assert.equal(rounds,3)
 assert.equal(pageStage,3)
 assert.equal((await h.query('task.get',{taskId})).metadata.routerReplyScopeSince,1)
 assert.deepEqual(h.sent.map(row=>row.text),['格式 A 已验。',final])
})

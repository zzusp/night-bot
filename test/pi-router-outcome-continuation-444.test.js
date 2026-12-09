import test from 'node:test'
import assert from 'node:assert/strict'
import {channelMessage,eventually,requestEnvelope,requestText,requestTools,residentRouterHost} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const call=(tool,args)=>({tool,args})
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(m=>m.role==='assistant')?.tool_calls?.at(-1)?.function?.name:undefined
const workInput=body=>requestText(body).flatMap(text=>{try{const value=JSON.parse(text);return value?.task?.taskId?[value]:[]}catch{return []}}).at(-1)

test('ordinary blocked Work reuses its exact verified result after Router settles the inbox entry',{timeout:nativeTestTimeout(45000)},async t=>{
 const taskId='work-outcome-follow-up',path='work/cached-catalog.txt',proof='catalog record 444: verified'
 const note='Only read the cached catalog record at work/cached-catalog.txt; no change to the original goal.'
 const workSessions=new Set()
 let readAttempt=false,readVerified=false,completed=false,checked=false,receivedNote,firstOutcome,original,scope
 const h=await residentRouterHost(t,async body=>{
   const last=lastCall(body),tools=requestTools(body)
   if(tools.includes('task_result')){
     const input=workInput(body)
     if(!input||last==='task_result')return {text:'Done'}
     workSessions.add(input.task.sessionId)
     if(!input.routerContinuation?.length){
       if(!last)return call('write',{path,content:proof})
       assert.equal(last,'write')
       return call('task_result',{decision:{action:'blocked',summary:'External service is unavailable.',evidence:[],limitations:['Online result unverified']}})
     }
     receivedNote=input.routerContinuation[0]
     assert.equal(receivedNote.text,note)
     if(!last){readAttempt=true;return call('read',{path})}
     assert.equal(last,'read')
     assert.match(JSON.stringify(body.messages.at(-1).content),/catalog record 444: verified/)
     readVerified=true
     return call('task_result',{decision:{action:'complete',summary:'Verified the retained catalog record.',evidence:[proof],limitations:[]}})
   }
   const events=requestEnvelope(body,'Router 请求：')?.events
   const event=events?.[0]
   if(!event||last==='resident_router_settle'&&event.id!==firstOutcome?.id)return {text:'Done'}
   const settle=()=>call('resident_router_settle',{operationId:'settle:'+event.id,eventIds:[event.id]})
   if(event.kind==='source.message'){
     original=event
     scope=requestEnvelope(body,'Router 请求：').conversationId
     if(last)return settle()
     return call('resident_task_plan',{operationId:'plan',sourceId:event.sourceId,messageVersion:event.messageVersion,dependencies:[],
       tasks:[{taskId,title:'Verify catalog record',objective:'Verify catalog record',requirements:[],handoff:'Verify the catalog record.'}]})
   }
   if(!['task.completed','task.blocked'].includes(event.kind)||event.taskId!==taskId)return settle()
   if(event.taskEvent.result.action!=='blocked'){
     assert.ok(readVerified)
     assert.equal(receivedNote.eventId,firstOutcome.id)
     const task=await h.query('task.get',{taskId})
     const generation=(await h.query('router.get',{conversationId:scope})).generation
     await assert.rejects(h.store.command({id:'try-previous-outcome-with-current-versions',kind:'router.task-action',args:{
       conversationId:scope,generation,operationId:'old-result-new-versions',kind:'task.reopen',sameGoal:true,inputSource:false,
       sourceId:original.sourceId,messageVersion:original.messageVersion,
       action:{taskId,expectedRequirementRevision:task.requirementRevision,expectedControlRevision:task.controlRevision},
       continuation:{eventId:firstOutcome.id,text:note}}}),/ROUTER_OUTCOME_CONTINUATION_STALE/)
     assert.equal((await h.query('task.get',{taskId})).runSequence,2)
     completed=true
     return settle()
   }
   const args={kind:'reopen',sameGoal:true,taskId,continuation:note}
   if(!last){
     firstOutcome=event
     return call('resident_task_action',{...args,operationId:'wrong-result',continuationOutcomeId:'another-outcome'})
   }
   if(!checked){
     assert.match(JSON.stringify(body.messages.at(-1).content),/Not executed: Error: ROUTER_OUTCOME_CONTINUATION_SCOPE/)
     assert.equal(readAttempt,false)
     checked=true
     return settle()
   }
   if(last==='resident_router_settle')return call('resident_task_action',{...args,operationId:'current-result',continuationOutcomeId:event.id})
   assert.doesNotMatch(JSON.stringify(body.messages.at(-1).content),/ROUTER_OUTCOME_CONTINUATION|DYNAMIC_TASK_REVISION_STALE/)
   return {text:'Done'}
 },{config:{globalRouter:true},strictModelDecisions:true})
 await h.receive(channelMessage('work-444',{text:'Verify the catalog record without changing external data.'}))
 await eventually(()=>completed,'same Work completed the follow-up read')
 await h.service.whenIdle()
 assert.equal(checked,true)
 assert.ok(readAttempt&&readVerified)
 assert.equal(workSessions.size,1)
 assert.equal((await h.query('task.get',{taskId})).runSequence,2)
 assert.equal(h.sent.length,0)
})

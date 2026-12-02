import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createExternalProgressJobs,createExternalProgressLedger,externalProgressSchema} from '../src/channels/router-external-progress.js'
import {residentRouterHost,channelMessage,requestEnvelope,requestText,eventually} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const observed='2026-12-02T08:00:00.000Z',nextAt='2026-12-02T09:00:00.000Z',retryAt='2026-12-02T08:30:00.000Z'
function ledger(t) {
 const db=new DatabaseSync(':memory:'),tasks=new Map(),events=[]
 t.after(()=>db.close());db.exec(externalProgressSchema)
 const taskFor=(id,scope)=>{const task=tasks.get(id);return task?.scope===scope?task:undefined}
 const engine=createExternalProgressLedger({db,changed:result=>result,conversationOf:()=>{},taskFor,viewTask:taskFor,
   enqueue:(conversationId,id,row)=>{const event={id,eventId:id,conversationId,...row};events.push(event);return event}})
 let serial=0
 const query=(action,args={})=>engine.query({kind:'router.external-progress.'+action,conversationId:'a',now:observed,...args})
 const command=(action,args)=>engine.command('router.external-progress.'+action,{conversationId:'a',now:observed,...args},String(++serial))
 const add=(taskId,{scope='a',actor='owner',...fields}={})=>{
   tasks.set(taskId,{taskId,scope,ownerActorId:actor,status:'active',control:'active',requirementRevision:1,controlRevision:1,contextRevision:0,leaseEpoch:1})
   return command('put',{conversationId:scope,taskId,key:'acceptance',reader:'fixture-reader',target:'test-object',waitingFor:'Wait for the designated reviewer',nextAt:observed,
     taskVersion:[1,1,0],expectedRevision:0,...fields}).watch
 }
 const claim=(watchIds,args={})=>command('claim',{watchIds,nextAt,retryAt,notifyFailureAfter:2,...args})
 const finish=(flightId,args={})=>command('finish',{flightId,status:'complete',cursor:'external-version-2',evidence:'A new review was posted.',...args})
 return {tasks,events,query,command,add,claim,finish,project:engine.project}
}

test('due pages do not strand 201 ties and share only a same-access read across pages',t=>{
 const h=ledger(t)
 for(let i=0;i<201;i++)h.add('task-'+i)
 const first=h.query('due')
 assert.equal(first.watches.length,200);assert.ok(first.nextCursor)
 const second=h.query('due',{cursor:first.nextCursor})
 assert.equal(second.watches.length,1);assert.equal(second.nextCursor,null)
 assert.equal(new Set([...first.watches,...second.watches].map(w=>w.taskId)).size,201)
 const queued=h.claim(first.watches.map(w=>w.id))
 assert.equal(queued.flights.length,1)
 assert.equal(h.claim(second.watches.map(w=>w.id)).flights.length,0,'the 201st check joins the already pending read')
 const anotherActor=h.add('actor-bound',{actor:'another'})
 const otherScope=h.add('separate-scope',{scope:'b'})
 assert.equal(h.claim([anotherActor.id]).flights.length,1)
 assert.throws(()=>h.claim([otherScope.id]),{code:'ROUTER_PROGRESS_SCOPE'})
 assert.equal(h.claim([otherScope.id],{conversationId:'b'}).flights.length,1)
 h.finish(queued.flights[0].id)
 assert.equal(h.events.length,1);assert.equal(h.project(h.events[0]).observations.length,201)
})

test('incomplete reads preserve checkpoints; a changed goal invalidates queued and already returned evidence',t=>{
 const h=ledger(t),one=h.add('one',{cursor:'old-version'}),two=h.add('two',{cursor:'old-version',waitingFor:'Wait for a different answer'})
 const outstanding=h.claim([one.id,two.id])
 h.finish(outstanding.flights[0].id,{status:'incomplete',cursor:'must-not-be-saved'})
 assert.equal(h.events.length,0)
 assert.equal(h.query('get',{watchId:one.id}).cursor,'old-version')
 assert.equal(h.query('get',{watchId:one.id}).lastCheck.status,'incomplete')
 assert.equal(h.query('get',{watchId:one.id}).nextAt,retryAt)
 const failure=h.claim([one.id,two.id],{now:retryAt,retryAt:'2026-12-02T08:40:00Z'})
 h.finish(failure.flights[0].id,{status:'unavailable',now:retryAt})
 assert.equal(h.events.length,1)
 assert.ok(h.project(h.events[0]).observations.every(row=>row.status==='unavailable'))
 const success=h.claim([one.id,two.id],{now:'2026-12-02T08:40:00Z',retryAt:'2026-12-02T08:50:00Z'})
 h.finish(success.flights[0].id,{now:'2026-12-02T08:40:00Z'})
 const event=h.events[1]
 assert.deepEqual(new Set(h.project(event).observations.map(row=>row.taskId)),new Set(['one','two']))
 h.tasks.get('one').contextRevision++
 assert.deepEqual(h.project(event).observations.map(row=>row.taskId),['two'])
 const other=h.claim([two.id],{now:nextAt,nextAt:'2026-12-02T10:00:00Z',retryAt:'2026-12-02T09:10:00Z'})
 h.tasks.get('two').control='paused'
 h.finish(other.flights[0].id,{now:nextAt,cursor:'new-while-paused'})
 assert.equal(h.events.length,2)
 assert.equal(h.query('get',{watchId:two.id}).cursor,'external-version-2')
 assert.equal(h.project(event).observations.length,0)
})

test('startup recovery records an interrupted read without replaying it or advancing its cursor',async t=>{
 const h=ledger(t),w=h.add('first',{cursor:'initial'})
 h.claim([w.id],{notifyFailureAfter:1})
 let providerCalls=0,wakes=0
 const service=createExternalProgressJobs({
   ctx:{get:()=>({externalProgressReader(){providerCalls++;throw Error('must not replay')}})},
   command:async(kind,args)=>({result:h.command(kind.split('.').at(-1),{...args,now:observed})}),
   query:async kind=>h.query(kind.split('.').at(-1)),wake:()=>{wakes++},
 })
 await service.recover()
 await service.recover()
 assert.equal(providerCalls,0);assert.equal(wakes,1)
 const current=h.query('get',{watchId:w.id})
 assert.equal(current.cursor,'initial');assert.equal(current.lastCheck.status,'unavailable')
 assert.equal(current.nextAt,retryAt);assert.equal(current.checking,false)
 assert.equal(h.events.length,1)
 await service.close()
})

test('watch refresh only retains a checkpoint for the same task version and condition',t=>{
 const h=ledger(t),watch=h.add('first',{cursor:'old-version'})
 h.tasks.get('first').contextRevision++
 const refreshed=h.command('put',{...watch,taskVersion:[1,1,1],expectedRevision:watch.revision,
   cursor:undefined,waitingFor:'Identify the newly requested candidate'}).watch
 assert.equal(refreshed.cursor,undefined)
 assert.equal(refreshed.current,true)
 assert.deepEqual(h.query('task',{taskId:'first'}).watches.map(w=>w.id),[watch.id])
 assert.deepEqual(h.query('task',{taskId:'first',conversationId:'other'}).watches,[])
})

const call=(tool,args={})=>({tool,args})
const lastCall=body=>body.messages.at(-1)?.role==='tool'?body.messages.findLast(message=>message.tool_calls)?.tool_calls?.at(-1)?.function.name:undefined
const workInput=body=>requestText(body).flatMap(text=>{try{const row=JSON.parse(text);return row?.task?.taskId?[row]:[]}catch{return []}}).at(-1)

test('Router registers a generic reader, checks it in the background, and continues only the relevant original task', {timeout:nativeTestTimeout(50000)}, async t=>{
 let source,scope,watchA,watchB,reads=0,progressEvent,accepted,firstResults=0
 const tasks=['external-a','external-b'],sessions=new Map(),continuations=[]
 const h=await residentRouterHost(t,body=>{
  const input=requestEnvelope(body,'Router 请求：'),last=lastCall(body)
  if(!input&&!body.tools?.some(tool=>tool.function.name==='resident_router_settle')){
    const work=workInput(body)
    if(!work||last==='task_result')return {text:'Done'}
    const {taskId,sessionId}=work.task
    const set=sessions.get(taskId)??new Set();set.add(sessionId);sessions.set(taskId,set)
    if(work.routerContinuation){continuations.push([taskId,work.routerContinuation[0].text]);return call('task_result',{decision:{action:'complete',summary:'Verified the authorized candidate',evidence:[],limitations:[]}})}
    return call('task_result',{decision:{action:'blocked',summary:'Waiting on external evidence',evidence:[],limitations:[]}})
  }
  if(!input||last==='resident_router_settle')return {text:'Done'}
  const row=input.events[0],settle=()=>call('resident_router_settle',{operationId:'settle:'+row.id,eventIds:input.events.map(row=>row.id)})
  const result=()=>JSON.parse(body.messages.at(-1).content)
  if(row.kind==='source.message'&&!source){
    source=row.source
    return call('resident_task_plan',{operationId:'prepare',sourceId:source.sourceId,messageVersion:source.version,dependencies:[],
      tasks:tasks.map(taskId=>({taskId,title:taskId,objective:'Verify '+taskId,requirements:[],handoff:'Check only the authorized fixture.'}))})
  }
  if(row.kind==='task.completed'&&row.taskEvent.result.action==='blocked'){firstResults++;return settle()}
  if(row.kind==='router.self-check'&&row.selfCheck.taskIds.includes(tasks[0])){
    if(!last)return call('resident_external_progress_readers')
    if(last==='resident_external_progress_readers'||last==='resident_external_progress_put'&&!watchA){
      const put=(taskId,waitingFor)=>call('resident_external_progress_put',{operationId:'put:'+taskId,taskId,key:'candidate',reader:'fixture-reader',
        target:'scope-confirmed-object',waitingFor,nextAt:observed,taskVersion:[1,1,0],expectedRevision:0})
      if(last==='resident_external_progress_readers'){
        assert.equal(result().readers[0].id,'fixture-reader')
        return put(tasks[0],'Wait until candidate A is ready')
      }
      watchA=result().watch.id
      return put(tasks[1],'Wait until candidate B is ready')
    }
    if(last==='resident_external_progress_put'){watchB=result().watch.id;return call('resident_external_progress_query')}
    if(last==='resident_external_progress_query'){
      assert.deepEqual(new Set(result().watches.map(item=>item.id)),new Set([watchA,watchB]))
      const time=new Date(Date.now()+3600000).toISOString()
      return call('resident_external_progress_check',{operationId:'check-both',watchIds:[watchA,watchB],nextAt:time,retryAt:time,notifyFailureAfter:2})
    }
    if(last==='resident_external_progress_check')assert.equal(result().accepted,2)
    return settle()
  }
  if(row.kind==='router.external-progress.completed'){
    if(last==='resident_task_action'){accepted=result();return settle()}
    progressEvent=row
    assert.equal(row.externalProgress.evidence,'Candidate A is ready; candidate B still needs sign-off.')
    assert.equal(row.externalProgress.observations.length,2)
    return call('resident_task_action',{operationId:'continue-a',taskId:tasks[0],kind:'reopen',sameGoal:true,
      externalProgressEventId:row.id,watchId:watchA,expectedRequirementRevision:1,expectedControlRevision:1,
      continuation:'Verify ready candidate A; candidate B is not part of this task.'})
  }
  return settle()
 },{config:{globalRouter:true}})
 scope=h.host.ctx.channels.identity(channelMessage('external-evidence')).sessionId
 let release
 const readerWait=new Promise(resolve=>{release=resolve})
 t.after(()=>release())
 h.host.ctx.channels.registerExternalProgressReader('fixture-reader',{target:'A fixture object ID',concurrency:1,async read(input){
   assert.equal(input.conversationId,scope);assert.equal(input.target,'scope-confirmed-object');reads++
   await readerWait
   return {complete:true,cursor:'fixture-v2',evidence:'Candidate A is ready; candidate B still needs sign-off.'}
 }})
 await h.receive(channelMessage('external-evidence'))
 await h.service.whenIdle()
 assert.ok(firstResults>=1)
 await h.service.routerSelfCheck(Date.now())
 const clock=await h.query('router.self-check.clock')
 await h.service.routerSelfCheck(clock.nextAt)
 await eventually(()=>reads===1,'an independent background read starts')
 await h.service.whenIdle()
 try{
  await h.receive(channelMessage('another-user-message',{text:'Foreground fixture'}))
  await h.service.whenIdle()
  assert.equal(progressEvent,undefined)
 }finally{release()}
 await eventually(()=>continuations.length===1,'Router resumes the original Work after the external read')
 await h.service.whenIdle()
 assert.equal(accepted.result.task.taskId,tasks[0])
 assert.equal(reads,1)
 assert.deepEqual(continuations,[[tasks[0],'Verify ready candidate A; candidate B is not part of this task.']])
 assert.deepEqual([...sessions.values()].map(set=>set.size),[1,1])
 assert.equal((await h.query('task.get',{taskId:tasks[1]})).runSequence,1)
 assert.equal(h.sent.length,0)
})

import {createHash} from 'node:crypto'
import {containsSecret} from '../memory/format.js'

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fail=code=>{throw Object.assign(Error(code),{code})}
const name=value=>typeof value==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(value)
const text=(value,max)=>typeof value==='string'&&value.trim().length>0&&value.length<=max&&!containsSecret(value)
const stamp=value=>{
  if(typeof value!=='string'||!Number.isFinite(Date.parse(value)))fail('ROUTER_PROGRESS_TIME_INVALID')
  return new Date(value).toISOString()
}
const version=task=>[task.requirementRevision,task.controlRevision,task.contextRevision??0]
const group=watch=>hash([watch.conversationId,watch.actorId,watch.reader,watch.target])
const newState=(task,watch)=>!!task&&task.ownerActorId===watch.actorId&&task.control==='active'&&!task.archivedAt
  &&!task.archiveRestoreHold&&!task.archiveRestore?.reviewRequired&&
  (task.status==='active'||task.status==='completed'&&!task.completion?.goalDeliveredAt)&&hash(version(task))===hash(watch.taskVersion)

export const externalProgressSchema=`
CREATE TABLE IF NOT EXISTS dynamic_external_progress(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, due TEXT NOT NULL, flight TEXT, read_key TEXT NOT NULL, body TEXT NOT NULL CHECK(json_valid(body))
);
CREATE INDEX IF NOT EXISTS dynamic_external_progress_due ON dynamic_external_progress(scope,due,id) WHERE flight IS NULL;
CREATE INDEX IF NOT EXISTS dynamic_external_progress_task ON dynamic_external_progress(scope,json_extract(body,'$.taskId'),due,id);
CREATE INDEX IF NOT EXISTS dynamic_external_progress_flight ON dynamic_external_progress(flight) WHERE flight IS NOT NULL;
CREATE INDEX IF NOT EXISTS dynamic_external_progress_key ON dynamic_external_progress(read_key,flight) WHERE flight IS NOT NULL;
`

// Persist addresses and evidence, not business decisions. All timing and
// disposition inputs originate with the Router; no provider runs on a clock.
export function createExternalProgressLedger({db,changed,conversationOf,taskFor,viewTask,enqueue}){
 const read=id=>{const row=db.prepare('SELECT body FROM dynamic_external_progress WHERE id=?').get(id);return row&&JSON.parse(row.body)}
 const save=w=>db.prepare(`INSERT INTO dynamic_external_progress(id,scope,due,flight,read_key,body) VALUES (?,?,?,?,?,?)
 ON CONFLICT(id) DO UPDATE SET due=excluded.due,flight=excluded.flight,read_key=excluded.read_key,body=excluded.body`).run(w.id,w.conversationId,w.nextAt,w.flight?.id??null,group(w),JSON.stringify(w))
 const valid=w=>newState(viewTask(w.taskId,w.conversationId),w)
 const scoped=(id,scope)=>{const w=read(id);if(!w||w.conversationId!==scope)fail('ROUTER_PROGRESS_SCOPE');return w}
 const exposed=({actorId,flight,incarnation,evidenceFlight,failureFlight,...w})=>({...w,checking:!!flight,current:valid({actorId,...w})})
 const namespace='router.external-progress.'
 return {
  command(kind,a,commandId){
   if(!kind.startsWith(namespace))return
   const action=kind.slice(namespace.length)
   if(action!=='finish')conversationOf(a)
   if(action==='put'){
    const task=taskFor(a.taskId,a.conversationId),id='external-progress:'+hash([a.conversationId,a.taskId,a.key]),prior=read(id)
    if(!task||!name(a.reader)||!text(a.key,100)||!text(a.target,500)||!text(a.waitingFor,700)
      ||a.cursor!==undefined&&!text(a.cursor,400)||hash(a.taskVersion)!==hash(version(task)))fail('ROUTER_PROGRESS_INVALID')
    if((prior?.revision??0)!==a.expectedRevision)fail('ROUTER_PROGRESS_REVISION_STALE')
    const same=prior&&prior.reader===a.reader&&prior.target===a.target&&prior.actorId===task.ownerActorId
      &&prior.waitingFor===a.waitingFor&&hash(prior.taskVersion)===hash(a.taskVersion)
    const cursor=a.cursor??(same?prior.cursor:undefined)
    const watch={id,conversationId:a.conversationId,taskId:a.taskId,actorId:task.ownerActorId,key:a.key,reader:a.reader,
      target:a.target,waitingFor:a.waitingFor,nextAt:stamp(a.nextAt),taskVersion:a.taskVersion,revision:(prior?.revision??0)+1,incarnation:commandId,
      ...(cursor===undefined?{}:{cursor}),failures:0}
    if(!valid(watch))fail('ROUTER_PROGRESS_TASK_STALE')
    save(watch);return changed({watch:exposed(watch)})
   }
   if(action==='remove'){
    const w=scoped(a.watchId,a.conversationId)
    if(w.revision!==a.expectedRevision)fail('ROUTER_PROGRESS_REVISION_STALE')
    db.prepare('DELETE FROM dynamic_external_progress WHERE id=?').run(w.id)
    return changed({removed:true})
   }
   if(action==='claim'){
    const now=stamp(a.now),nextAt=stamp(a.nextAt),retryAt=stamp(a.retryAt)
    if(nextAt<=now||retryAt<=now||!Array.isArray(a.watchIds)||!a.watchIds.length||a.watchIds.length>200||
      new Set(a.watchIds).size!==a.watchIds.length||!Number.isSafeInteger(a.notifyFailureAfter)||a.notifyFailureAfter<1||a.notifyFailureAfter>100)
      fail('ROUTER_PROGRESS_INVALID')
    const flights=new Map(),skipped=[]
    for(const id of a.watchIds){
      const w=scoped(id,a.conversationId)
      if(w.flight||w.nextAt>now||!valid(w)){skipped.push(id);continue}
      const readKey=group(w),prior=db.prepare('SELECT body FROM dynamic_external_progress WHERE read_key=? AND flight IS NOT NULL LIMIT 1').get(readKey)
      const running=prior&&JSON.parse(prior.body).flight
      const flight={id:running?.id??'external-read:'+hash([commandId,readKey]),nextAt,retryAt,notifyFailureAfter:a.notifyFailureAfter}
      save({...w,flight})
      if(!running)flights.set(flight.id,{id:flight.id,conversationId:w.conversationId,actorId:w.actorId,reader:w.reader,target:w.target})
    }
    return changed({flights:[...flights.values()],skipped,...a.requestHash?{requestHash:a.requestHash}:{}})
   }
   if(action==='finish'){
    const now=stamp(a.now),ok=a.status==='complete'&&text(a.cursor,400)&&text(a.evidence,1800)
    const status=ok?'complete':a.status==='incomplete'?'incomplete':'unavailable'
    const deliveries=[]
    let scope
    const pending=db.prepare('SELECT body FROM dynamic_external_progress WHERE flight=? ORDER BY id').all(a.flightId)
    for(const {body} of pending){
      const w=JSON.parse(body),{flight,...rest}=w
      scope??=w.conversationId
      const task=viewTask(w.taskId,w.conversationId)
      if(!newState(task,w)){save({...rest,lastCheck:{status:'stale',at:now}});continue}
      const changed=ok&&w.cursor!==a.cursor,failures=ok?0:w.failures+1
      const next={...rest,nextAt:ok?flight.nextAt:flight.retryAt,failures,lastCheck:{at:now,status:ok?(changed?'changed':'unchanged'):status}}
      const failureDue=!ok&&failures===flight.notifyFailureAfter
      if(ok){next.cursor=a.cursor;delete next.failureFlight}
      if(changed)next.evidenceFlight=a.flightId
      if(failureDue)next.failureFlight=a.flightId
      save(next)
      if(changed||failureDue)
        deliveries.push({watchId:w.id,taskId:w.taskId,revision:w.revision,incarnation:w.incarnation,leaseEpoch:task.leaseEpoch??0,taskVersion:w.taskVersion,status:next.lastCheck.status})
    }
    const event=deliveries.length?enqueue(scope,a.flightId,{kind:'router.external-progress.completed',
      externalProgress:{observations:deliveries,...ok?{evidence:a.evidence}:{}}}):null
    return changed(event?{eventId:event.id,conversationId:scope}:{})
   }
   fail('ROUTER_PROGRESS_INVALID')
  },
  query(q){
   if(!q.kind.startsWith(namespace))return
   if(q.kind===namespace+'pending'){
    return db.prepare('SELECT DISTINCT flight AS id FROM dynamic_external_progress WHERE flight IS NOT NULL').all().map(row=>row.id)
   }
   if(q.kind===namespace+'flight-current'){
    return db.prepare('SELECT body FROM dynamic_external_progress WHERE flight=?').all(q.flightId).some(({body})=>valid(JSON.parse(body)))
   }
   if(q.kind===namespace+'get')return exposed(scoped(q.watchId,q.conversationId))
   if(q.kind===namespace+'due'||q.kind===namespace+'task'){
    const byTask=q.kind===namespace+'task'
    const args=[q.conversationId,byTask?q.taskId:stamp(q.now)]
    if(q.cursor){
      if(typeof q.cursor.id!=='string')fail('ROUTER_PROGRESS_CURSOR_INVALID')
      args.push(stamp(q.cursor.nextAt),q.cursor.id)
    }
    const rows=db.prepare(`SELECT body FROM dynamic_external_progress WHERE scope=? AND ${byTask?"json_extract(body,'$.taskId')=?":'flight IS NULL AND due<=?'}
      ${q.cursor?'AND (due,id)>(?,?)':''} ORDER BY due,id LIMIT 201`).all(...args)
    const page=rows.slice(0,200).map(({body})=>exposed(JSON.parse(body))),last=page.at(-1)
    return {watches:page,nextCursor:rows.length>200?{nextAt:last.nextAt,id:last.id}:null}
   }
  },
  project(event){
   if(!event.externalProgress)return
   const observations=event.externalProgress.observations.filter(row=>{
    const w=read(row.watchId)
    return w&&w.conversationId===event.conversationId&&w.incarnation===row.incarnation&&(row.status==='changed'?w.evidenceFlight:w.failureFlight)===event.eventId&&valid(w)&&(viewTask(w.taskId,w.conversationId)?.leaseEpoch??0)===row.leaseEpoch
   })
   return {observations:observations.map(({incarnation,...row})=>row),...observations.length&&event.externalProgress.evidence?{evidence:event.externalProgress.evidence}:{}}
  },
 }
}

export function createExternalProgressJobs({ctx,command,query,wake}){
 const queues=new Map(),jobs=ctx.get('jobs'),channels=ctx.get('channels')
 const active=new Set()
 let submitting=0,closed=false
 const finish=async(id,status,value)=>{
  const complete=status==='complete'&&text(value?.cursor,400)&&text(value?.evidence,1800)
  const result=(await command('router.external-progress.finish',{flightId:id,now:new Date().toISOString(),
    status:complete?'complete':status==='complete'?'incomplete':status,...complete?{cursor:value.cursor,evidence:value.evidence}:{}},
  'external-progress-finish:'+id)).result
  if(result.eventId)void Promise.resolve().then(()=>wake(result.conversationId)).catch(()=>{})
 }
 return {
  readers:scope=>channels.externalProgressReaders(scope),
  async submit(args){
   if(closed)fail('ROUTER_PROGRESS_CLOSED')
   submitting++
   try{
   const id='external-progress-submit:'+hash([args.conversationId,args.operationId])
   const existing=await query('receipt.get',{id})
   const requestHash=hash(Object.keys(args).sort().filter(key=>key!=='now'&&key!=='generation').map(key=>[key,args[key]]))
   if(existing&&existing.result.requestHash!==requestHash)fail('ROUTER_PROGRESS_OPERATION_CONFLICT')
   const {result,replayed}=existing?{result:existing.result,replayed:true}:await command('router.external-progress.claim',{...args,requestHash},id)
   if(!replayed)for(const flight of result.flights){
    const reader=channels.externalProgressReader(flight.reader,flight.conversationId)
    if(closed||!reader){await finish(flight.id,'unavailable');continue}
    let queue=queues.get(reader)
    if(!queue){queue=jobs.createDeadlineQueue({kind:'router-external-progress',label:'External progress reader',outputLimitBytes:8192,concurrency:reader.concurrency??Infinity,timeoutMs:600000});queues.set(reader,queue)}
    active.add(flight.id)
    queue.enqueue(flight.id,{deadlineAt:Date.now()+600000,run:async signal=>{
      if(!await query('router.external-progress.flight-current',{flightId:flight.id}))return {complete:false}
      if(channels.externalProgressReader(flight.reader,flight.conversationId)!==reader)fail('ROUTER_PROGRESS_READER_UNAVAILABLE')
      signal.throwIfAborted();return reader.read({...flight,signal})
    },settle:async({status,value})=>{
      try{await finish(flight.id,status==='completed'?(value?.complete===true?'complete':'incomplete'):'unavailable',value)}
      finally{active.delete(flight.id)}
    }})
   }
   return {accepted:args.watchIds.length-result.skipped.length,replayed,skipped:result.skipped}
   }finally{submitting--}
  },
  async recover(){
   for(const id of await query('router.external-progress.pending'))if(!submitting&&!active.has(id))await finish(id,'unavailable')
  },
  close(){closed=true;return Promise.all([...queues.values()].map(queue=>queue.close()))},
 }
}

const short=(maxLength)=>({type:'string',minLength:1,maxLength}),integer={type:'integer',minimum:0}
const schema=(required,properties)=>({type:'object',additionalProperties:false,required,properties})
export function externalProgressTools({service,conversationId,generation,query,command,current}){
 const scope={conversationId,generation}
 const mutator=(action,spec)=>({...spec,execute:async(args,exec)=>{await current(exec);return action(args)}})
 return [
  {name:'resident_external_progress_readers',description:'列出已配置的只读外部核查入口。没有合适入口时记录缺项，不猜对象、不调用写工具。',
    isConcurrencySafe:()=>true,parameters:schema([],{}),execute:async(_,exec)=>{await current(exec);return {readers:service.readers(conversationId)}}},
  mutator(async args=>{
    if(!service.readers(conversationId).some(reader=>reader.id===args.reader))fail('ROUTER_PROGRESS_READER_UNAVAILABLE')
    return (await command('router.external-progress.put',{...scope,...args},'external-progress-put:'+hash([conversationId,args.operationId]))).result
  },{name:'resident_external_progress_put',description:'登记或更新原任务正在等待的外部条件。key 是该条件的稳定名称；reader 选已配置的只读入口，target 是准确对象标识，不是链接猜测或凭据。taskVersion 依次为需求、控制、上下文版本，新登记 expectedRevision=0。由 Router 选 nextAt；只是登记，不会自动请求外部。',
    parameters:schema(['operationId','taskId','key','reader','target','waitingFor','nextAt','taskVersion','expectedRevision'],{
     operationId:short(250),taskId:short(300),key:short(100),reader:short(64),target:short(500),waitingFor:short(700),nextAt:short(40),cursor:short(400),
     taskVersion:{type:'array',items:integer,minItems:3,maxItems:3},expectedRevision:integer})}),
  mutator(async args=>(await command('router.external-progress.remove',{...scope,...args},'external-progress-remove:'+hash([conversationId,args.operationId]))).result,
   {name:'resident_external_progress_remove',description:'原条件已满足、不再等待或已改目标时，移除对应核查。不结束或更改任务。',
    parameters:schema(['operationId','watchId','expectedRevision'],{operationId:short(250),watchId:short(300),expectedRevision:integer})}),
  {name:'resident_external_progress_query',description:'按 watchId 读单条，或按 taskId 查原任务已登记的条件（包括尚未到期）；两者都省略就查本会话已到期的核查条件，每页 200 条，nextCursor 续页；current=false 不派，重新核对并更新或移除。不读外部平台。',
   isConcurrencySafe:()=>true,parameters:schema([],{watchId:short(300),taskId:short(300),cursor:schema(['nextAt','id'],{nextAt:short(40),id:short(300)})}),
   execute:async({watchId,taskId,cursor},exec)=>{
     if(watchId&&(taskId||cursor))fail('ROUTER_PROGRESS_INVALID')
     await current(exec)
     if(watchId)return query('router.external-progress.get',{...scope,watchId})
     return taskId?query('router.external-progress.task',{...scope,taskId,...cursor?{cursor}:{}})
       :query('router.external-progress.due',{...scope,...cursor?{cursor}:{},now:new Date().toISOString()})
    }},
  mutator(args=>service.submit({...scope,...args,now:new Date().toISOString()}),
   {name:'resident_external_progress_check',description:'Router 选中到期项后提交异步只读核查，不等结果。一个调用带一页，继续翻页没有整轮上限。相同对象与同一访问范围共用本次读取。nextAt 是完整核查后的再查时间，retryAt 是失败或不完整的再试时间；notifyFailureAfter 是连续多少次失败才要回报。先保存完整证据才推进标记；没变化只记账。',
    parameters:schema(['operationId','watchIds','nextAt','retryAt','notifyFailureAfter'],{operationId:short(250),
      watchIds:{type:'array',items:short(300),minItems:1,maxItems:200,uniqueItems:true},nextAt:short(40),retryAt:short(40),
      notifyFailureAfter:{type:'integer',minimum:1,maximum:100}})}),
 ]
}

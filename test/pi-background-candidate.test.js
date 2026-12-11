import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {AgentSession,ModelRuntime,SettingsManager,SessionManager} from '@earendil-works/pi-coding-agent'
import {InMemoryCredentialStore,InMemoryModelsStore,createAssistantMessageEventStream} from '@earendil-works/pi-ai'
import {compactPiCandidate,snapshotPiCompaction} from '../src/runtime/pi-background-candidate.js'

async function fixture(t,{onStream}={}){
 const cwd=await mkdtemp(join(tmpdir(),'night-compaction-candidate-'));t.after(()=>rm(cwd,{recursive:true,force:true}))
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsStore:new InMemoryModelsStore(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false})
 const model=runtime.getModels().find(m=>m.provider==='openai')??runtime.getModels()[0]
 await runtime.setRuntimeApiKey(model.provider,'scripted-only')
 let calls=0
 runtime.registerProvider(model.provider,{api:model.api,streamSimple:(_model,context,options)=>{
  calls++;assert.equal(context.tools?.length??0,0)
  const stream=createAssistantMessageEventStream()
  const message={role:'assistant',content:[{type:'text',text:'Preserved facts and remaining work.'}],api:model.api,provider:model.provider,model:model.id,timestamp:1,stopReason:'stop',usage:{input:100,output:10,cacheRead:0,cacheWrite:0,totalTokens:110,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}
  if(onStream)onStream({stream,message,options,context})
  else queueMicrotask(()=>{stream.push({type:'done',reason:'stop',message});stream.end(message)})
  return stream
 }})
 const manager=SessionManager.inMemory(cwd)
 for(let i=0;i<12;i++){
  manager.appendMessage({role:'user',content:'Source '+i+' '+('retained information '.repeat(100)),timestamp:i*2})
  manager.appendMessage({role:'assistant',content:[{type:'text',text:'Response '+i+' '+('useful details '.repeat(100))}],api:model.api,provider:model.provider,model:model.id,timestamp:i*2+1,stopReason:'stop',usage:{input:5000,output:1000,cacheRead:0,cacheWrite:0,totalTokens:6000,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}})
 }
 return {manager,args:{cwd,agentDir:join(cwd,'agent'),resolved:{modelRuntime:runtime,model,thinkingLevel:'off'},settingsManager:SettingsManager.inMemory({packages:[],compaction:{keepRecentTokens:500,reserveTokens:1024},retry:{enabled:false}})},calls:()=>calls}
}

test('native candidate compact leaves live journal untouched and tail can be published through Pi',async t=>{
 const f=await fixture(t),snapshot=snapshotPiCompaction(f.manager)
 const cleaned=[]
 const dispose=AgentSession.prototype.dispose
 t.mock.method(AgentSession.prototype,'dispose',function(){cleaned.push(this.sessionId);return dispose.call(this)})
 const result=await compactPiCandidate({...f.args,snapshot,signal:new AbortController().signal})
 assert.equal(cleaned.length,1,'only candidate disposal cleans provider resources')
 assert.notEqual(cleaned[0],snapshot.header.id,'candidate must not dispose foreground provider session')
 assert.equal(result.summary,'Preserved facts and remaining work.')
 assert.ok(f.calls()>0)
 assert.deepEqual(snapshotPiCompaction(f.manager),snapshot)
 assert.ok(snapshot.entries.some(e=>e.id===result.firstKeptEntryId))
 f.manager.appendCompaction(result.summary,result.firstKeptEntryId,result.tokensBefore,result.details,false,result.usage)
 assert.ok(f.manager.buildSessionProjection().messages.some(m=>JSON.stringify(m).includes(result.summary)))
})

test('Router detached snapshot retains the native cut, not superseded or sibling history',async t=>{
 const f=await fixture(t),manager=f.manager,branch=manager.getBranch(),kept=branch[12]
 manager.appendMessage({role:'system',content:'Effective instructions',timestamp:100})
 manager.appendCompaction('Previous summary',kept.id,6000,{readFiles:['known.md']})
 const retainedLeaf=manager.getLeafId()
 manager.branch(branch[4].id)
 const sibling=manager.appendMessage({role:'user',content:'Other branch only',timestamp:101})
 manager.branch(retainedLeaf)
 manager.appendContextEdit(kept.id,{content:'Corrected retained source'})
 manager.appendMessage({role:'user',content:'Newest request '+'new evidence '.repeat(300),timestamp:102})
 const full=snapshotPiCompaction(manager),projection=manager.buildSessionProjection()
 const read=manager.getEntry.bind(manager)
 const getEntry=t.mock.method(manager,'getEntry',read)
 const getEntries=t.mock.method(manager,'getEntries',()=>assert.fail('Router candidate read the whole journal'))
 const sliced=snapshotPiCompaction(manager,{activeContext:true})
 getEntry.mock.restore();getEntries.mock.restore()
 assert.equal(getEntry.mock.calls.at(-1).arguments[0],kept.id)
 assert.ok(!sliced.entries.some(entry=>entry.id===sibling))
 assert.equal(sliced.entries[0].id,kept.id)
 assert.equal(sliced.entries[0].parentId,null)
 assert.equal(manager.getEntry(kept.id).parentId,kept.parentId)
 assert.equal(sliced.leafId,full.leafId)
 const isolated=SessionManager.inMemory(f.args.cwd,undefined,[sliced.header,...sliced.entries])
 assert.deepEqual(isolated.buildSessionProjection().messages,projection.messages)
 assert.deepEqual(isolated.buildContextEntries().map(entry=>entry.id),projection.entries.map(entry=>entry.sourceEntry.id))
 const nativeResult=await compactPiCandidate({...f.args,snapshot:full,role:'conversation-router'})
 const slicedResult=await compactPiCandidate({...f.args,snapshot:sliced,role:'conversation-router'})
 assert.deepEqual(slicedResult,nativeResult)
 assert.ok(manager.getBranch().some(entry=>entry.id===slicedResult.firstKeptEntryId))
 assert.deepEqual(snapshotPiCompaction(manager),full)
})
test('aborted candidate cannot return a late provider result or alter original history',async t=>{
 const controller=new AbortController()
 const f=await fixture(t,{onStream:({stream,message})=>queueMicrotask(()=>{controller.abort(new Error('new input'));stream.push({type:'done',reason:'stop',message});stream.end(message)})})
 const snapshot=snapshotPiCompaction(f.manager)
 await assert.rejects(compactPiCandidate({...f.args,snapshot,signal:controller.signal}))
 assert.deepEqual(snapshotPiCompaction(f.manager),snapshot)
 assert.ok(f.calls()>0)
})

test('already cancelled candidate does not dispatch or copy a changed live tail',async t=>{
 const f=await fixture(t),snapshot=snapshotPiCompaction(f.manager)
 f.manager.appendMessage({role:'user',content:'new incoming work',timestamp:999})
 const changed=snapshotPiCompaction(f.manager)
 await assert.rejects(compactPiCandidate({...f.args,snapshot,signal:AbortSignal.abort(new Error('preempted'))}),/preempted/)
 assert.equal(f.calls(),0)
 assert.deepEqual(snapshotPiCompaction(f.manager),changed)
})

for(const [role,marker] of [['channel-triage','triage'],['conversation-router','router'],['task','task']])test(`detached ${role} uses native role instructions without live journal mutation`,async t=>{
 const f=await fixture(t,{onStream:({stream,message,context})=>{
  assert.match(JSON.stringify(context),new RegExp('NIGHT_ROLE_SUMMARY='+marker))
  assert.match(JSON.stringify(context),/持久记忆只保留条目 ID 和版本引用/)
  assert.match(JSON.stringify(context),/NIGHT_CONTEXT_RETENTION/)
  assert.match(JSON.stringify(context),/未验证/)
  assert.match(JSON.stringify(context),/不删除或改写Pi原始会话/)
  assert.match(JSON.stringify(context),/一次要求或批准不得变为长期偏好或持续授权/)
  if(role==='conversation-router'){assert.match(JSON.stringify(context),/可选复测不当成交付条件/);assert.match(JSON.stringify(context),/附来源和适用范围/)}
  queueMicrotask(()=>{stream.push({type:'done',reason:'stop',message});stream.end(message)})
 }}),snapshot=snapshotPiCompaction(f.manager)
 const result=await compactPiCandidate({...f.args,snapshot,role,signal:new AbortController().signal})
 assert.ok(result.summary);assert.deepEqual(snapshotPiCompaction(f.manager),snapshot)
})

test('role summary failure cancels native compaction without generic fallback or journal edits',async t=>{
 const f=await fixture(t,{onStream:({stream,message})=>queueMicrotask(()=>{
  const failed={...message,content:[],stopReason:'error',errorMessage:'fixture summary unavailable'}
  stream.push({type:'error',reason:'error',error:failed});stream.end(failed)
 })}),snapshot=snapshotPiCompaction(f.manager)
 await assert.rejects(compactPiCandidate({...f.args,snapshot,role:'conversation-router',signal:new AbortController().signal}),/Compaction cancelled/)
 assert.equal(f.calls(),1,'role summary failure must not dispatch a generic fallback')
 assert.deepEqual(snapshotPiCompaction(f.manager),snapshot)
})

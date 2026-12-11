import {join} from 'node:path'
import {memoryHost,scriptedSkillGeneration,controlScenarioName} from './memory-host.js'
import {nativeTestTimeout} from './native-lifecycle.js'
import {GLOBAL_ROUTER_SESSION,residentActionName,controlLookupFields} from '../../src/channels/router-identity.js'
import {STANDALONE_SELF_CHECK_SCOPE} from '../../src/channels/router-self-check.js'
import {openResidentStore} from '../../packages/dingtalk-core/store.js'
import {openDynamicTaskStore} from '../../packages/dingtalk-core/dynamic-task-store.js'
import {openTaskSessionService} from '../../packages/dingtalk-core/task-session-service.js'

export const requestText = body => body.messages.flatMap(message => typeof message.content === 'string'
  ? [message.content] : (message.content ?? []).filter(part => part.type === 'text').map(part => part.text))
export const controlDependency=(taskId,{operationId,dependencyId,completionEventId,decision,evidence})=>({tool:'resident_delegate',args:{kind:'dependency',taskId,dependencyDecision:{operationId,dependencyId,completionEventId,decision,evidence}}})
export const controlFollowUp=({taskId,taskVersion:_,...followUp})=>({tool:'resident_delegate',args:{kind:'follow-up',taskId,followUp}})
export const routerCallName=call=>call?.name==='resident_delegate'||call?.name==='resident_lookup'
  ?controlCallName(call.name,JSON.parse(call.arguments)):call?.name
const controlCallName=(name,args)=>{const label=controlScenarioName(name,args);return label!==name?label:residentActionName(name,args)}
export const routerResultName=row=>controlCallName(row.name,row.args)
export const requestTools = body => body.tools?.map(tool => tool.function.name) ?? []
// Older scenario scripts still express business operations by semantic name.
// Translate their scripted requests, not the observed catalogue or journal.
export function controlFixtureDecision(body,decision){
  if(!decision)return decision
  const tools=new Map(body.tools?.map(tool=>[tool.function.name,tool.function.parameters?.properties]))
  const control=tools.get('resident_delegate'),lookup=tools.get('resident_lookup')
  const convert=call=>{
    if(call.tool==='resident_task_action'&&control?.taskAction){
      const {kind,taskId,...taskAction}=call.args
      return {...call,tool:'resident_delegate',args:{kind,taskId,taskAction}}
    }
    const field=Object.keys(controlLookupFields).find(key=>controlLookupFields[key]===call.tool)
    if(control?.lookup&&(call.tool==='resident_lookup'||field&&control.lookup.properties?.[field])){
      const {lookupSessionId,...selection}=field?{[field]:call.args}:call.args
      return {...call,tool:'resident_delegate',args:{kind:'lookup',lookup:selection,...lookupSessionId?{lookupSessionId}:{}}}
    }
    return field&&lookup?.[field]?{...call,tool:'resident_lookup',args:{[field]:call.args}}:call
  }
  return decision.toolBatch?{...decision,toolBatch:decision.toolBatch.map(convert)}:convert(decision)
}

export function requestEnvelope(body, prefix) {
  for (const text of requestText(body).toReversed()) {
    const line = text.split('\n').find(value => value.startsWith(prefix))
    if (line) return JSON.parse(line.slice(prefix.length))
  }
}
export const channelMessage = (id, extra = {}) => ({type:'chat-room',channelId:'resident-fixture',
  conversationId:'shared-room',senderId:'alice',messageId:String(id),text:'Original request '+id,...extra})

export async function eventually(read, description, signal) {
  const timeout = AbortSignal.timeout(nativeTestTimeout(15000))
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  for (;;) {
    if (stop.aborted) throw new Error('Timed out: '+description, {cause:stop.reason})
    const result = await read()
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

// Uses the real Host, official Pi factory, HTTP model endpoint and channel
// transport. Only the model response and external send/readback are scripted.
export async function residentRouterHost(t, decide, options = {}) {
  let opened, closed = false
  t.after(close)
  // Persistent Router tests should not accidentally compact a scripted model's
  // fixed transcript. Compression itself has a dedicated small-window test.
  const configured=options.hostOptions?.hostConfig
  const f = await memoryHost(t, async body=>scriptedSkillGeneration(body)??controlFixtureDecision(body,await decide(body)), {...options.hostOptions,strictModelDecisions:options.strictModelDecisions,hostConfig:config=>{
    config.providers.fixture.models[0].contextWindow=262144
    return typeof configured==='function'?configured(config):configured??{}
  }}), sent = [], readbacks = [], results = []
  const config = {...f.config.model, workspaceDir:f.host.ctx.runtimePaths.workspaces,
    dbPath:join(f.host.ctx.runtimePaths.state, 'tasks.sqlite'),instanceId:'resident-router-fixture',
    initialize:true,asyncOutcomeAssessment:false,selfCheckBatchMs:0,ownerActorId:'owner',webActorId:'owner',agentPreset:'night-bot',reasoningMode:'inherit',
    ...options.config}
  async function open() {
    const ctx = f.host.ctx, residentStore = await openResidentStore(ctx.storageDomain)
    const rawStore = await openDynamicTaskStore({...config,initialize:config.initialize,privateFileRecipient:source=>ctx.channels.privateFileRecipient(source)})
    const store = options.wrapStore ? options.wrapStore(rawStore) : rawStore
    const service = await openTaskSessionService({ctx,config,store,residentStore,
      readResource:options.readResource,
      legacy:{getAgentConfig:()=>({...config,agentNames:['assistant']}),getGroup:id=>residentStore.getGroup(id)},
      notifications:{send:async()=>{throw Error('Channel replies must use registered transport')},
        readback:async()=>{throw Error('Channel replies must use registered transport')}}})
    opened = {service,store,residentStore}
    ctx.on('tools/result',(execution,result)=>results.push({name:execution.name,args:execution.arguments,sessionId:execution.agent?.id,result}))
    for(const channelId of options.channelIds??['resident-fixture'])ctx.channels.registerTransport(channelId, {
      capabilities:options.transportCapabilities,
      ...options.channelAccountKey?{outboundAccountKey:()=>options.channelAccountKey(channelId)}:{},
      ...options.correctionTransport,
      ...(options.privatePeer?{privatePeer:options.privatePeer}:{}),
      ...(options.sendFile?{sendFile:options.sendFile}:{}),
      ...(options.readbackFile?{readbackFile:options.readbackFile}:{}),
      ...(options.canSend?{canSend:options.canSend}:{}),
      async send(envelope) {
        sent.push(structuredClone(envelope))
        return options.send ? options.send(envelope) : {messageId:'visible-'+sent.length}
      },
      async readback(envelope) {
        readbacks.push(structuredClone(envelope))
        return options.readback ? options.readback(envelope) : {messageId:'visible-'+sent.length,visible:true}
      },
    })
    closed = false
  }
  async function close() {
    if (closed) return
    closed = true
    try { await opened?.service.close() }
    catch(error){const detail=value=>({message:value?.message,code:value?.code,stack:value?.stack,errors:value?.errors?.map(detail)});t.diagnostic(JSON.stringify({routerHostClose:detail(error)}));throw error}
    finally { try { await opened?.store.close() } finally { await opened?.residentStore.close() } }
  }
  await open()
  return {...f,get host(){return f.host},get service(){return opened.service},get store(){return opened.store},
    get residentStore(){return opened.residentStore},sent,readbacks,results,close,
    receive:input=>f.host.ctx.channels.receive(input),
    query:(kind,args={})=>opened.store.query({kind,...args}),
    async restart(options,updates){await close();if(updates)Object.assign(config,updates);await f.close();await f.boot();await open();await opened.service.recover(options)},
  }
}

// Put actual follow-up facts in the existing ledger rather than depending on
// the retired unplanned-task sweep to manufacture a review event.
export async function scheduleFixtureReview(h,taskIds,at) {
 const nextAt=new Date(at).toISOString()
 for(const taskId of taskIds){
  const t=await h.query('task.get',{taskId})
  const conversationId=await h.query('router.work-scope',{taskId})??t.groupId??STANDALONE_SELF_CHECK_SCOPE
  await h.store.command({id:'ensure-fixture-review:'+conversationId,kind:'router.ensure',args:{conversationId,sessionId:GLOBAL_ROUTER_SESSION}})
  await h.store.command({id:'fixture-review:'+taskId+':'+nextAt,kind:'router.external-progress.follow-up',
   args:{conversationId,taskId,taskVersion:[t.requirementRevision,t.controlRevision,t.contextRevision??0],nextStep:{action:'Check fixture acceptance',owner:'Router',waitKind:'scheduled',expectedAt:nextAt,estimated:false}}})
 }
}

export function requestEvidence(body){
  const content=body.messages.findLast(message=>message.role==='user')?.content
  const text=Array.isArray(content)?content.map(part=>part.text??'').join('\n'):content
  const current=text?.match(/<current_evidence>\n([\s\S]+?)\n<\/current_evidence>/)
  if(!current)return JSON.parse(text)
  const history=text.match(/<history_reference>\n([\s\S]+?)\n<\/history_reference>/)
  return {...JSON.parse(current[1]),...history?JSON.parse(history[1]):{}}
}

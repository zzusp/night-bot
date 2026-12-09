import {createHash} from 'node:crypto'
import {realpath} from 'node:fs/promises'
import {isAbsolute,join,resolve} from 'node:path'
import {atomicWrite,readRegular,withLock,failure} from '../../src/runtime/files.js'
import {inside} from '../../src/runtime/paths.js'

export const name='night-channel-fixer'
export const inject=['channels','runtimePaths']
const reasons={turn:'Your stage is ready',returned:'A task you requested was returned to you',awaited:'Someone is waiting on you',chase:'Your wait is due for a check-back',escalate:'A task you raised is stuck',escalate_wait:'A task you raised is stuck'}
const digest=value=>createHash('sha256').update(value).digest('hex')
const sorted=value=>Array.isArray(value)?value.map(sorted):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).filter(k=>k!=='spent_seconds').sort().map(k=>[k,sorted(value[k])])):value

export function validateConfig(config){
  if(!config||typeof config!=='object'||Array.isArray(config)||Object.keys(config).some(k=>!['server','tokenFile','pollIntervalMs'].includes(k)))throw failure('FIXER_CONFIG_INVALID')
  let url;try{url=new URL(config.server)}catch{throw failure('FIXER_CONFIG_INVALID')}
  if(url.username||url.password||url.search||url.hash||url.pathname!=='/'||!(url.protocol==='https:'||url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname)))throw failure('FIXER_CONFIG_INVALID')
  if(typeof config.tokenFile!=='string'||!config.tokenFile||isAbsolute(config.tokenFile)||config.tokenFile.includes('\0'))throw failure('FIXER_CONFIG_INVALID')
  const interval=config.pollIntervalMs??60000
  if(!Number.isSafeInteger(interval)||interval<1000||interval>86400000)throw failure('FIXER_CONFIG_INVALID')
  return {server:url.origin,tokenFile:config.tokenFile,pollIntervalMs:interval}
}

export function createFixerIngress({channels,paths,channelId,server,tokenFile,fetchImpl=fetch}){
  const file=join(paths.state,'channels','fixer',digest(channelId)+'.json')
  let controller
  async function token(){
    const base=await realpath(paths.secrets),path=resolve(base,tokenFile)
    if(!inside(base,path)||!inside(base,await realpath(path)))throw failure('FIXER_TOKEN_PATH_INVALID')
    const value=(await readRegular(path))?.trim()
    if(!value||/[\r\n]/.test(value))throw failure('FIXER_TOKEN_INVALID')
    return value
  }
  async function get(path,secret){
    const response=await fetchImpl(server+path,{headers:{authorization:'Bearer '+secret},redirect:'manual',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(15000)])})
    if(!response.ok)throw failure('FIXER_HTTP_'+response.status)
    return response.json()
  }
  async function poll(){
    controller=new AbortController()
    try{return await withLock(file+'.lock',async()=>{
      const raw=await readRegular(file),state=raw?JSON.parse(raw):{version:1,entries:{}}
      if(state.version!==1||!state.entries||typeof state.entries!=='object')throw failure('FIXER_STATE_INVALID')
      const secret=await token(),me=await get('/api/me',secret),member=me?.member
      if(!Number.isSafeInteger(member?.id)||member.id<1||member.disabled===true)throw failure('FIXER_IDENTITY_INVALID')
      const binding=digest(JSON.stringify([server,member.id]))
      if(state.binding&&state.binding!==binding)throw failure('FIXER_IDENTITY_CHANGED')
      state.binding=binding
      const save=()=>atomicWrite(file,JSON.stringify(state)+'\n')
      const deliver=async()=>{
        if(!state.pending)return
        const result=await channels.receive(state.pending.envelope)
        if(result?.accepted!==true||!result.sourceId)throw failure('FIXER_INBOX_NOT_ACCEPTED')
        state.entries[state.pending.key]=state.pending.entry
        delete state.pending
        await save()
      }
      await deliver()
      const items=await get('/api/ready',secret)
      if(!Array.isArray(items))throw failure('FIXER_READY_INVALID')
      const seen=new Set(),rows=[]
      for(const item of items){
        if(!item||typeof item!=='object'||typeof item.ref!=='string'||!item.ref||item.ref.length>128||!Object.hasOwn(reasons,item.reason))throw failure('FIXER_READY_INVALID')
        const key=digest(JSON.stringify([item.ref,item.reason]))
        if(seen.has(key))throw failure('FIXER_READY_DUPLICATE')
        seen.add(key);rows.push({item,key,fingerprint:digest(JSON.stringify(sorted(item)))})
      }
      let changed=false
      for(const [key,entry] of Object.entries(state.entries))if(entry.active&&!seen.has(key)){entry.active=false;changed=true}
      if(changed||!raw)await save()
      for(const {item,key,fingerprint} of rows){
        const prior=state.entries[key]
        if(prior?.active&&prior.fingerprint===fingerprint)continue
        const generation=(prior?.generation??0)+1
        const observedAt=new Date().toISOString()
        const text=JSON.stringify({source:'Fixer ready snapshot',observedAt,reason:item.reason,reasonMeaning:reasons[item.reason],task:item})
        if(text.length>32000)throw failure('FIXER_READY_ITEM_TOO_LARGE')
        const envelope={type:'chat-room',channelId,conversationId:'fixer-'+binding,senderId:'fixer-account-'+member.id,senderName:'Fixer',conversationName:'Fixer',messageId:'fixer-'+digest(JSON.stringify([binding,key,generation,fingerprint])),text,sentAt:observedAt,platformFlags:{automated:true,fixerReason:item.reason}}
        state.pending={key,entry:{active:true,fingerprint,generation},envelope}
        await save();await deliver()
      }
      return {items:items.length}
    })}finally{controller=undefined}
  }
  return {poll,abort:()=>controller?.abort()}
}

export async function apply(ctx,config={}){
  if(config.enabled!==true)return
  if(!ctx.runtimePaths.secrets)throw failure('FIXER_PORTABLE_LAYOUT_REQUIRED')
  const normalized=validateConfig({server:config.server,tokenFile:config.tokenFile,pollIntervalMs:config.pollIntervalMs})
  const ingress=createFixerIngress({channels:ctx.channels,paths:ctx.runtimePaths,channelId:config.channelId,...normalized})
  let stopped=false,timer,active=Promise.resolve(),closing
  const stop=()=>closing??=(async()=>{stopped=true;clearTimeout(timer);ingress.abort();await active.catch(()=>{});unregister()})()
  const unregister=ctx.channels.registerTransport(config.channelId,{send:async()=>{throw failure('FIXER_OUTBOUND_UNSUPPORTED')},readback:async()=>undefined,canSend:()=>false})
  ctx.effect(()=>stop,'Fixer channel shutdown');ctx.on('night/stopping',stop)
  ctx.on('night/ready',()=>{
    const tick=()=>{if(stopped)return;active=ingress.poll().catch(error=>{if(!stopped)ctx.logger.warn('Fixer ingress: '+(error.code??'FIXER_POLL_FAILED'))}).finally(()=>{if(!stopped)timer=setTimeout(tick,normalized.pollIntervalMs)})}
    tick()
  })
}

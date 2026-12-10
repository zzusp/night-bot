import {createHash} from 'node:crypto'
export const GLOBAL_ROUTER_SCOPE='night-bot-global-router'
export const GLOBAL_ROUTER_SESSION='router-global-v1'
export const isGlobalRouter=header=>header?.id===GLOBAL_ROUTER_SESSION&&header.conversationId===GLOBAL_ROUTER_SCOPE
  &&header.generation===1&&header.runtimeOwner==='conversation-router'

export const residentOperationId=(conversationId,key)=>'router-operation:'+createHash('sha256').update(JSON.stringify([conversationId,key])).digest('hex')
export const routerScheduleId=operationId=>'schedule-'+createHash('sha256').update(operationId).digest('hex')
export const routerScheduleRequestDigest=({title,prompt,at,every_seconds})=>createHash('sha256').update(JSON.stringify([title,prompt,at,every_seconds])).digest('hex')

export const controlLookupFields=Object.freeze({
  taskRecord:'resident_task_query',
  taskSearch:'resident_task_lookup_context',
  sourceHistory:'resident_source_query',
  sourceRecord:'resident_source_get',
})
export const residentLookupArgs=(name,args)=>name==='resident_lookup'?args:name==='resident_delegate'&&args?.kind==='lookup'?args.lookup:undefined
export const controlLookupField=(name,args)=>{
 const lookup=residentLookupArgs(name,args)
 return lookup&&Object.keys(controlLookupFields).find(key=>lookup[key]!==undefined)
}
export const residentTaskRead=(name,args)=>name==='resident_task_query'||controlLookupField(name,args)==='taskRecord'
export const residentTaskDecision=(name,args)=>name==='resident_task_action'
  ||name==='resident_delegate'&&args?.taskAction!==undefined
export const residentInboxDecision=(name,args)=>name==='resident_router_settle'
  ||name==='resident_delegate'&&args?.kind==='inbox-decision'&&args.inboxDecision&&typeof args.inboxDecision==='object'
  &&!Array.isArray(args.inboxDecision)&&Object.keys(args).every(key=>['kind','inboxDecision','lookupSessionId'].includes(key))
export const residentActionArgs=(name,args)=>name==='resident_delegate'&&args?.kind==='inbox-decision'
  ?args.inboxDecision:name==='resident_delegate'&&args?.taskAction!==undefined
  ?{...args.taskAction,taskId:args.taskId,kind:args.kind}:controlLookupField(name,args)?residentLookupArgs(name,args)[controlLookupField(name,args)]:residentLookupArgs(name,args)??args

export const residentActionName=(name,args)=>residentInboxDecision(name,args)?'resident_router_settle':controlLookupFields[controlLookupField(name,args)]??(residentLookupArgs(name,args)?'resident_lookup':residentTaskDecision(name,args)?'resident_task_action':name==='resident_delegate'?({close:'resident_task_close',delivered:'resident_task_delivered','follow-up':'resident_progress_follow_up',dependency:'resident_dependency_evaluate'}[args?.kind]??name):name)

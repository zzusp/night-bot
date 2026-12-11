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
export const delegateControlActions=Object.freeze({
 plan:'plan-work',
 'review-self-check':'review-self-check',
 'record-historical-review':'record-historical-review',
 'review-outcome':'review-outcome',
 'review-task-batch':'review-task-batch',
 'link-task':'link-task',
 'fetch-materials':'fetch-materials',
 'reuse-reply':'reuse-reply',
 'maintain-memory':'maintain-memory',
 'forget-memory':'forget-memory',
 'review-memory':'review-memory',
 'reconcile-memory':'reconcile-memory',
 'set-resource-temperature':'set-resource-temperature',
 'manage-skill':'manage-skill',
})
const historicalActionNames=Object.freeze({
 resident_task_plan:'plan-work',resident_self_check_tasks:'list-self-check-tasks',resident_self_check_review:'review-self-check',
 resident_historical_review_record:'record-historical-review',resident_task_outcome_review:'review-outcome',
 resident_task_review_batch:'review-task-batch',resident_inbox_link_task:'link-task',
 resident_task_fetch_materials:'fetch-materials',resident_task_reuse_reply:'reuse-reply',
 resident_memory_remember:'maintain-memory',
 resident_memory_forget:'forget-memory',
 resident_memory_review:'review-memory',
 resident_memory_reconcile:'reconcile-memory',
 resident_resource_temperature:'set-resource-temperature',
 resident_skill_mutate:'manage-skill',
})
export const delegateControlAction=(name,args)=>name==='resident_delegate'&&Object.hasOwn(delegateControlActions,args?.kind)?delegateControlActions[args.kind]:undefined
export const delegateSelfCheckTasks=(name,args)=>name==='resident_delegate'&&args?.kind==='lookup'?args.lookup?.selfCheckTasks:undefined

export const residentActionArgs=(name,args)=>delegateControlAction(name,args)?args[args.kind]:delegateSelfCheckTasks(name,args)??(name==='resident_delegate'&&args?.kind==='inbox-decision'
  ?args.inboxDecision:name==='resident_delegate'&&args?.taskAction!==undefined
  ?{...args.taskAction,taskId:args.taskId,kind:args.kind}:controlLookupField(name,args)?residentLookupArgs(name,args)[controlLookupField(name,args)]:residentLookupArgs(name,args)??args)

export function residentActionName(name,args){
 const action=delegateControlAction(name,args)
 if(action)return action
 if(delegateSelfCheckTasks(name,args))return 'list-self-check-tasks'
 if(Object.hasOwn(historicalActionNames,name))return historicalActionNames[name]
 if(residentInboxDecision(name,args))return 'resident_router_settle'
 const field=controlLookupField(name,args)
 if(field)return controlLookupFields[field]
 if(residentLookupArgs(name,args))return 'resident_lookup'
 if(residentTaskDecision(name,args))return 'resident_task_action'
 return name==='resident_delegate'
  ?({close:'resident_task_close',delivered:'resident_task_delivered','follow-up':'resident_progress_follow_up',dependency:'resident_dependency_evaluate'}[args?.kind]??name)
  :name
}

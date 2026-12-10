import {GLOBAL_ROUTER_SESSION,isGlobalRouter,residentLookupArgs} from '../channels/router-identity.js'
import {inDay} from './calendar.js'
import {recordScheduleWrite} from './schedule-evidence.js'

const decisionTools=new Set(['resident_task_plan','resident_task_action','resident_task_delegate','resident_delegate','resident_router_reply',
 'resident_channel_send','resident_router_settle','resident_self_check_review','resident_task_lookup_async'])

/** Trust only the global Router's committed records. No arguments, raw tool
 * output, thinking, prompts or cross-day transcript text leave the journal. */
export async function collectRouterDay({persistence,day,timezone,cutoff,scheduleWrites}){
 if(typeof persistence?.stat!=='function'||!await persistence.stat(GLOBAL_ROUTER_SESSION))return []
 const saved=await persistence.readNative(GLOBAL_ROUTER_SESSION,{requireComplete:true})
 if(!isGlobalRouter(saved.header))return []
 const facts=[],lookupIds=new Set(),backgroundIds=new Set()
 for(const row of saved.entries??[]){
  if(row.type==='message'&&row.message?.role==='assistant')for(const block of row.message.content??[])
   if(block.type==='toolCall'){
    const lookup=residentLookupArgs(block.name,block.arguments)
    if(lookup){lookupIds.add(block.id);if(lookup.background!==undefined)backgroundIds.add(block.id)}
   }
  if(!inDay(row.timestamp,day,timezone,cutoff))continue
  if(scheduleWrites)recordScheduleWrite(row,scheduleWrites)
  if(row.type==='custom_message'&&row.customType==='night.business-input'
    &&['conversation-router','conversation-router-held-review'].includes(row.details?.source?.kind)){
   facts.push({id:row.id,at:row.timestamp,title:'Router',kind:'router-input',text:'Router 接纳一批处理事件；接纳不代表任务完成。'})
  }else if(row.type==='message'&&row.message?.role==='toolResult'&&(decisionTools.has(row.message.toolName)&&!lookupIds.has(row.message.toolCallId)||backgroundIds.has(row.message.toolCallId))){
   const {toolName,isError}=row.message
   facts.push({id:row.id,at:row.timestamp,title:'Router',kind:isError?'router-tool-error':'router-tool-result',
    text:isError?'Router 工具报告错误：'+toolName:'Router 工具有返回：'+toolName+'；返回不代表送达或任务完成。'})
  }
 }
 // Reserve evidence capacity for failures, then add recent ordinary activity.
 return [...facts.filter(row=>row.kind==='router-tool-error').slice(-6),...facts.filter(row=>row.kind!=='router-tool-error').slice(-6)]
}

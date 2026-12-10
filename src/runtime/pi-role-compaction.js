import {CONTEXT_RETENTION_POLICY} from './context-retention-policy.js'
import {compact,convertToLlm} from '@earendil-works/pi-coding-agent'

const retention=[
 CONTEXT_RETENTION_POLICY,
 '以最新有效修订、取消、完成和更正替代旧结论；旧状态只可明确标注为已被替代。',
 '若本次为split turn，新事实明确指出替代的旧进行中状态，避免前后同时有效。不得从截断的工具结果推断未显示内容。',
 '持久记忆只保留条目 ID 和版本引用，不复制成永久规则；以当前记忆为准，不从旧摘要恢复已改删条目。',
 '任务与投递状态只是当时观察，不是当前事实或新授权。保留sourceId/version、taskId、notificationId等回查引用，外部系统已有报告不复制全文。',
 '区分模型意图、工具结果、持久收据、任务完成、通知冻结/送达及实际验收；prepared绝不推断为delivered。保留未决问题、向谁承诺什么以及下一步要查什么。',
]
const shared=[retention[0],'保留Pi默认摘要章节与必要引用。'+retention[1],...retention.slice(2)].join('\n')
const routerHandoff=[
 'NIGHT_ROLE_SUMMARY=router',
 ...retention,
 '这是写给压缩后继续工作的自己的交接，不是工作日报。用下列交接顺序代替 Pi 默认摘要章节，只写有内容的部分，正文不超过 2000 字。前三项优先。',
 '一、现在的局面：先写当前最重要的事、服务谁、目标和完成条件、做到哪一步。其他未结事项各留一行，写清最新事实、仍有效的约束及原消息或任务回查入口。',
 '二、我怎么决定的：每条写定了什么、为什么、什么情况才改；只保留会影响续办的取舍和走不通的路。可选复测不当成交付条件。',
 '三、接下来第一件事：写到可以直接动手，写明先查哪个任务、打开哪个文件或回哪条原消息；记下在跑的委派、结果回来后怎么接，以及已约定的检查时间。',
 '四、我还拿不准的：只留会影响下一步的未决问题、缺什么和怎么核实。',
 '五、别人在等我的：谁在等什么、约定何时、在哪条原对话接着回；有待确认的动作写明回查入口，不把已发送或待回执当成送达。',
 '六、本段新交办：只写仍有效且未在前面写过的要求和纠偏，附来源和适用范围，不重新罗列历史交办。',
 '同一事实只写一处。已结事项只在影响续办或避免重复时留一句和引用；不抄工具流水、完整回复、规则或可从现有账本找回的详细状态。',
].join('\n')
export const roleCompactionInstructions=role=>role==='channel-triage'?'NIGHT_ROLE_SUMMARY=triage\n'+shared+'\n分诊只保留对话指代、参与与首答约束、已分诊/承接来源及通知引用、需Router理解的问题。不维护任务执行清单，不保留完整发布或业务流水。':role==='conversation-router'?routerHandoff:role==='task'?'NIGHT_ROLE_SUMMARY=task\n'+shared+'\n任务执行摘要只保留当前目标与验收要求、已验证的决定、关键未决假设与阻塞及其核验入口、必要工作产物路径和未结效果回执。区分已执行与拟执行，不补造完成或回执；原始证据与详细流水回查任务材料、Pi日志和Host账本。':undefined

/** Only the public Pi compactor and authenticated session stream are reused.
 * Extension failure cancels compaction; Pi must not silently run a generic one. */
export function roleCompactionExtension({role,getSession,onError=()=>{}}){
 const instructions=roleCompactionInstructions(role)
 if(!instructions)return
 return {name:'night-role-summary',factory:pi=>pi.on('session_before_compact',async event=>{
  try{
   event.signal.throwIfAborted()
   const session=getSession(),selected=session.model
   const route=selected.api==='pi-virtual'?await session.modelRuntime.resolveModel(selected,convertToLlm(session.messages),{reason:'direct',thinkingLevel:session.thinkingLevel,signal:event.signal}):{model:selected,thinkingLevel:session.thinkingLevel}
   const result=await compact(event.preparation,route.model,undefined,undefined,[instructions,event.customInstructions].filter(Boolean).join('\n'),event.signal,route.thinkingLevel,session.agent.streamFunction,undefined,session.settingsManager.getRetrySettings())
   event.signal.throwIfAborted()
   return {compaction:result}
  }catch(error){onError(error);return {cancel:true}}
 })}
}

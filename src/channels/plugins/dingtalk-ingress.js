import {failure} from '../../runtime/files.js'
import {dwsReadJson} from './dingtalk-binding.js'
import {hash} from '../../memory/format.js'
import {messageTimestamp,normalizeResourceRefs} from '../../../packages/dingtalk-core/dws-bridge.js'

const present=value=>typeof value==='string'&&value.trim()!==''
export const isBoundPrivateAuthor=(binding,sender)=>present(sender)&&(sender===binding.peerId||sender===binding.actorId)
// 与 Host 冻结指纹一致；兼容识别不能改写该事实。
export function dingtalkInputFingerprint({principal,envelope:e}){
  return hash(JSON.stringify([principal,e.text,e.resourceRefs??[],e.quotedMessage??null,e.mentionedAgent??null,e.mentions??[],e.platformFlags??{}]))
}
function resourceIdentity(refs){
  if(!Array.isArray(refs)||refs.some(ref=>!['fileId','mediaId','dingtalkDoc'].includes(ref?.type)||!present(ref.resourceId)))return
  return JSON.stringify(refs.map(ref=>JSON.stringify([ref.type,ref.resourceId])).sort())
}
function imageCard(text){
  return /^(\[图片消息\]\(mediaId=(\$[^\s)]+)\))(?: 注意：如需下载使用dws chat message download-media命令下载)?$/u.exec(text)
}
function attachmentDisplayText(text,refs){
  const image=imageCard(text)
  if(image&&refs.some(ref=>ref.type==='mediaId'&&ref.resourceId===image[2]))return image[1]
  const file=/^(\[文件\] .+ fileId: ([^\s]+))(?: 注意：如需下载使用dws drive download命令下载)?$/u.exec(text)
  return file&&refs.some(ref=>ref.type==='fileId'&&ref.resourceId===file[2])?file[1]:text
}
/** 只消费已处理来源的可证明重复项，不重新接纳业务或放宽核心指纹。 */
export function retainedDingtalkDuplicate(identity,prior,source,{quoteSenderIds=[],exactRead=false}={}){
  const e=identity.envelope,version=e.messageVersion??1
  if(!prior||dingtalkInputFingerprint(identity)===prior.payloadHash||!source||source.routed!==true
    ||source.groupId!==identity.sessionId||source.messageId!==e.messageId||source.version!==version
    ||(prior.version??1)!==version||source.actorId!==identity.principal)return false
  const resources=source.resources??[],incoming=e.resourceRefs??[],anchors=resourceIdentity(resources),incomingAnchors=resourceIdentity(incoming)
  if(anchors===undefined||incomingAnchors===undefined||attachmentDisplayText(source.text,resources)!==attachmentDisplayText(e.text,incoming))return false
  if(anchors!==incomingAnchors){
    const occurredAt=messageTimestamp(prior.occurredAt),readAt=messageTimestamp(e.sentAt)
    if(!exactRead||Math.floor(occurredAt/1000)!==Math.floor(readAt/1000))return false
    const card=imageCard(source.text),selected=imageCard(e.text)
    const alias=card&&selected?.[2]===card[2]&&resources.length===1&&resources[0].type==='mediaId'&&resources[0].resourceId===card[2]
      &&incoming.length===2&&incoming.some(ref=>ref.type==='mediaId'&&ref.resourceId===card[2])
      &&incoming.some(ref=>ref.type==='mediaId'&&ref.resourceId.startsWith('@')&&ref.contentType==='image')
    if(!alias&&(source.text!==e.text||resources.some(ref=>ref.type==='mediaId')||!incoming.some(ref=>ref.type==='mediaId')
      ||anchors!==resourceIdentity(incoming.filter(ref=>ref.type!=='mediaId'))))return false
  }
  const quotes=[e.quotedMessage],quote=source.quote
  if(Boolean(quote)!==Boolean(e.quotedMessage))return false
  if(quote){
    if(quote.messageId!==e.quotedMessage.messageId||(quote.text??'')!==(e.quotedMessage.text??''))return false
    const actor=sender=>'channel-actor-'+hash(JSON.stringify([e.channelId,sender]))
    if(e.quotedMessage.senderId!==undefined&&actor(e.quotedMessage.senderId)!==quote.actorId)return false
    const senderId=quoteSenderIds.find(sender=>actor(sender)===quote.actorId)
    if(senderId!==undefined)quotes.push({messageId:quote.messageId,senderId,text:quote.text??''})
  }
  const recipientProof=[{platformFlags:e.platformFlags??{},mentions:e.mentions}]
  const flagKeys=Object.keys(recipientProof[0].platformFlags)
  const dwsFlagOnly=e.platformFlags?.messageAiSendFlag==='DWS'&&e.platformFlags.automated===true
    &&flagKeys.every(key=>['messageAiSendFlag','automated'].includes(key))
  if(dwsFlagOnly)recipientProof.push({platformFlags:{},mentions:e.mentions})
  if(exactRead&&prior.automated!==true&&e.mentionedAgent!==true
    &&e.mentions?.length===1&&e.mentions[0]===e.quotedMessage?.senderId
    &&(dwsFlagOnly||flagKeys.length===0&&anchors!==incomingAnchors))
    recipientProof.push({platformFlags:{},mentions:[]})
  if(prior.automated===true&&Object.keys(recipientProof[0].platformFlags).length===0)
    recipientProof.push({platformFlags:{messageAiSendFlag:'DWS',automated:true},mentions:e.mentions})
  const mentioned=[e.mentionedAgent]
  if(e.mentionedAgent!==true)mentioned.push(e.mentionedAgent===false?undefined:false)
  // SQLite 来源对象会按键排序；复用原生展示解析重建已观察到的附件字段顺序。
  const parsed=normalizeResourceRefs([],source.text),resourceVariants=[resources]
  if(resources.length)resourceVariants.push(resources.map(({type,resourceId,...metadata})=>({type,resourceId,...metadata})))
  if(incomingAnchors===anchors)resourceVariants.push(incoming)
  if(resourceIdentity(parsed)===anchors)resourceVariants.push(parsed)
  return recipientProof.some(fields=>resourceVariants.some(resourceRefs=>quotes.some(quotedMessage=>mentioned.some(mentionedAgent=>
    dingtalkInputFingerprint({...identity,envelope:{...e,text:source.text,resourceRefs,quotedMessage,mentionedAgent,...fields}})===prior.payloadHash))))
}
/** 原始回读保留作者的 open ID；不能用投影 senderId 代替。 */
export async function readExactDingtalkMessages(runner,binding,rows,{before,timeoutMs}={}){
  const ids=new Set(rows.map(row=>row.messageId)),messages=[]
  if(ids.size!==rows.length||[...ids].some(id=>!present(id)||/[\s,\u0000-\u001f]/u.test(id)))throw failure('DINGTALK_DEFERRED_IDENTITY_INVALID')
  const cutoff=before===undefined?Infinity:Date.parse(before)
  for(let offset=0;offset<rows.length;offset+=50){
    const expected=new Map(rows.slice(offset,offset+50).map(row=>[row.messageId,row]))
    const value=await dwsReadJson(runner,['chat','message','list-by-ids','--msg-ids',[...expected.keys()].join(',')],binding.profile,timeoutMs===undefined?undefined:{timeoutMs})
    const page=value.result
    if(value.success!==true||value.truncated===true||value.decryptFailedCount!==0||!Array.isArray(page?.messages)||page.success===false||page.partial===true||page.complete===false||page.hasMore===true||page.truncated===true||(page.failedCount??0)!==0||page.failures?.length)throw failure('DINGTALK_DEFERRED_HISTORY_INCOMPLETE')
    for(const row of page.messages){
      const saved=expected.get(row?.messageId),at=messageTimestamp(row?.createTime),originalAt=Date.parse(saved?.occurredAt)
      if(!saved||row.conversationId!==binding.conversationId||row.openConversationId!==undefined&&row.openConversationId!==binding.conversationId
        ||row.openMessageId!==undefined&&row.openMessageId!==row.messageId||!present(row.senderOpenDingTalkId)||row.senderIdentityVerified===false
        ||!Number.isFinite(at)||at>=cutoff||Math.floor(at/1000)!==Math.floor(originalAt/1000))throw failure('DINGTALK_DEFERRED_IDENTITY_INVALID')
      const quote=row.quotedMessage
      if(quote?.messageId&&quote.openMessageId&&quote.messageId!==quote.openMessageId)throw failure('DINGTALK_DEFERRED_IDENTITY_INVALID')
      messages.push({...row,createTime:saved.occurredAt,...quote?{quotedMessage:{...quote,messageId:quote.messageId??quote.openMessageId}}:{}})
      expected.delete(row.messageId)
    }
    if(expected.size)throw failure('DINGTALK_DEFERRED_HISTORY_INCOMPLETE')
  }
  return messages.sort((a,b)=>Date.parse(a.createTime)-Date.parse(b.createTime))
}
function historyMessages(value,config){
  if(!Array.isArray(value.messages)||value.complete!==true||value.hasMore!==false||value.partial===true||value.failedCount!==0||!Array.isArray(value.failures)||value.failures.length)throw failure('DINGTALK_HISTORY_INCOMPLETE')
  const binding=config.binding
  for(const message of value.messages){
    const sender=message.senderOpenDingTalkId??message.senderId
    if(!present(message.messageId)||message.conversationId!==binding.conversationId||!present(sender)||!Number.isFinite(messageTimestamp(message.createTime)))throw failure('DINGTALK_HISTORY_IDENTITY_INVALID')
    if(config.conversationType==='chat'&&!isBoundPrivateAuthor(binding,sender))throw failure('DINGTALK_HISTORY_PEER_MISMATCH')
  }
  return value.messages
}
/** 复用 bridge 已有的暂停、恢复、补拉和 drain；原生 ID 留在插件内部。 */
export function dingtalkIngressAdapter(adapter,config,{runner,getFromAt=()=>undefined,completeGroupRange,retryDeferredIngress,onRecall,onReaction,beforeRangeRead=async()=>{}}={}){
  return {...adapter,completeGroupRange,retryDeferredIngress,directVerifiedIngress:true,
    startGroupSubscription(conversationId,onEvent,{isCurrent}={}){
      if(conversationId!==config.binding.conversationId)throw failure('DINGTALK_INGRESS_TARGET_MISMATCH')
      const accept=event=>{
        if(event.conversation_id!==conversationId||isCurrent?.()===false)return
        const sender=event.sender_open_dingtalk_id??event.sender_id
        if(['user_im_message_reaction_group','user_im_message_reaction_o2o'].includes(event.type)){
          const direct=config.conversationType==='chat', expected=direct?'user_im_message_reaction_o2o':'user_im_message_reaction_group'
          const originalSender=event.sender_open_dingtalk_id,operator=event.operator_open_dingtalk_id
          const at=messageTimestamp(event.event_time??event.timestamp??event.operation_time)
          if(event.type!==expected||![event.message_id,originalSender,operator,event.operation_type].every(present)||!Number.isFinite(at))throw failure('DINGTALK_REACTION_IDENTITY_INVALID')
          if(direct&&![originalSender,operator].every(actor=>isBoundPrivateAuthor(config.binding,actor)))return
          if(typeof onReaction!=='function')return
          const reaction={messageId:event.message_id,originalSender,operator,operatorName:present(event.operator)?event.operator.trim().slice(0,120):undefined,operation:event.operation_type.trim().slice(0,48),
            name:present(event.reaction_name)?event.reaction_name.trim().slice(0,120):undefined,text:present(event.reaction_text)?event.reaction_text.trim().slice(0,120):undefined,occurredAt:new Date(at).toISOString()}
          if(!reaction.name&&!reaction.text)throw failure('DINGTALK_REACTION_IDENTITY_INVALID')
          return onReaction({...reaction,nativeEventId:present(event.event_id)?event.event_id:hash(JSON.stringify([event.type,conversationId,event.message_id,operator,reaction.operation,reaction.name,reaction.text,reaction.occurredAt]))})
        }
        if(config.conversationType==='chat'&&!isBoundPrivateAuthor(config.binding,sender))return
        if(['user_im_message_recall_group','user_im_message_recall_o2o'].includes(event.type)){
          const expected=config.conversationType==='chat'?'user_im_message_recall_o2o':'user_im_message_recall_group'
          const at=messageTimestamp(event.recall_time??event.event_time??event.timestamp)
          if(event.type!==expected||!present(event.message_id)||!present(sender)||!present(event.recaller_open_dingtalk_id)||!Number.isFinite(at))throw failure('DINGTALK_RECALL_IDENTITY_INVALID')
          if(typeof onRecall!=='function')throw failure('DINGTALK_RECALL_UNSUPPORTED')
          return onRecall({groupId:conversationId,messageId:event.message_id,senderOpenDingTalkId:sender,...event.sender_open_dingtalk_id==null?{senderIdentityVerified:false}:{},text:'[消息已撤回]',occurredAt:new Date(at).toISOString(),retraction:{senderId:event.recaller_open_dingtalk_id,at:new Date(at).toISOString()}})
        }
        return onEvent(event)
      }
      return config.conversationType==='chat'?adapter.startPrivateSubscription(config.binding.peerId,accept,{recalls:true,reactions:typeof onReaction==='function'}):adapter.startGroupSubscription(conversationId,accept,{recalls:true,reactions:typeof onReaction==='function'})
    },
    async readGroupRange(conversationId,range,{recovering=false}={}){
      if(conversationId!==config.binding.conversationId)throw failure('DINGTALK_INGRESS_TARGET_MISMATCH')
      const fromAt=getFromAt({recovering,end:range.end})
      await beforeRangeRead()
      if(fromAt!==undefined)range={...range,start:fromAt}
      const value=config.conversationType==='chat'
        ?await dwsReadJson(runner,['chat','+chat-messages','--open-dingtalk-id',config.binding.peerId,'--start',range.start,'--end',range.end,'--order','asc','--page-all'],config.profile)
        :await adapter.readGroupRange(conversationId,range)
      return {...value,messages:historyMessages(value,config)}
    }}
}

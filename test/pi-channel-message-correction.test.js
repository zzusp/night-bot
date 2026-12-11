import test from 'node:test'
import assert from 'node:assert/strict'
import {residentRouterHost,channelMessage,requestEnvelope,requestTools} from './fixtures/resident-router-host.js'
import {nativeTestTimeout} from './fixtures/native-lifecycle.js'

const correct=correction=>({tool:'resident_delegate',args:{kind:'correct-message',correction}})
const isCorrection=row=>row?.name==='resident_delegate'&&row.args?.kind==='correct-message'

for(const mode of ['edit','recall','recall-and-resend','unknown-recall','other-actor','self-recall','self-resend','self-unknown','self-foreign'])test('Router channel correction: '+mode,{timeout:nativeTestTimeout(30000)},async t=>{
 const calls=[]
 const self=mode.startsWith('self-'),unknown=['unknown-recall','self-unknown'].includes(mode),recall=['recall','self-recall','self-foreign'].includes(mode)
 const resend=['recall-and-resend','self-resend'].includes(mode)
 let h,oldId,attempts=0
 h=await residentRouterHost(t,body=>{
  const packet=requestEnvelope(body,'Router 请求：'),event=packet?.events.find(row=>row.source)
  if(!event)return {text:'Idle'}
  const source=event.source,last=h.results.at(-1)
  if(body.messages.at(-1)?.role==='tool'&&last?.name==='resident_router_settle')return {text:'Settled'}
  const toolArgs={sourceId:source.sourceId,messageVersion:source.version}
  const correction=source.messageId==='fix'
  assert.ok(!requestTools(body).includes('resident_router_correct_message'))
  const args=()=>({...toolArgs,...mode==='recall-and-resend'?{messageId:'visible-1'}:{notificationId:oldId},action:recall?'recall':unknown||resend?'recall-and-resend':'edit',...recall?{}:{text:'正确数字是 6。'},...self?{selfDetected:true}:{}})
  if(correction&&mode==='recall'&&body.messages.at(-1)?.role!=='tool')return {tool:'resident_lookup',args:{reply:{keyword:'旧数字是 9'}}}
  if(correction&&mode==='recall'&&last?.name==='resident_delegate'&&last.args?.kind==='lookup'&&last.args.lookup?.reply){
   const [reply]=last.result.value.result.reply.replies
   assert.equal(reply.notificationId,oldId)
   attempts++
   return correct({...toolArgs,notificationId:reply.notificationId,action:'recall'})
  }
  if(body.messages.at(-1)?.role!=='tool'&&(!correction||attempts===0)){
   if(!correction)return {tool:'resident_router_reply',args:{...toolArgs,operationId:'old-outbound',text:'旧数字是 9。'}}
   attempts++
   return correct(args())
  }
  if(correction&&isCorrection(last)&&attempts===1){
   attempts++
   return correct(args())
  }
  return {tool:'resident_router_settle',args:{operationId:'settle:'+event.id,eventIds:[event.id],noTaskDispositions:[{eventId:event.id,sourceQuote:source.text,outcome:correction?'context-only':'handled-inline',reason:correction?'Correction handled without a separate reply.':'Answered directly.'}]}}
 },{config:{globalRouter:true},channelIds:['resident-fixture','other-fixture'],
  readback:async envelope=>({messageId:'visible-'+h.sent.length,conversationId:envelope.conversationId,visible:true}),correctionTransport:{
  correctionIdentity:()=> 'test-bot',
  readCorrectionTarget:async()=>true,
  correctMessage:async(envelope,_notice,request)=>{
   calls.push({envelope,request})
   if(unknown)return null
   return {messageId:request.messageId,conversationId:envelope.conversationId,...request.action==='edit'?{edited:true}:{recalled:true}}
  },
 }})
 await h.receive(channelMessage('original',{text:'原问题'}));await h.service.whenIdle()
 const [old]=await h.query('notification.list');oldId=old.id
 assert.equal(old.state,'delivered')
 const different=['recall-and-resend','self-foreign'].includes(mode)
 await h.receive(channelMessage('fix',{text:mode==='recall'?'把你之前说旧数字是 9 的消息撤回，不用补发。':'更正这条消息，正确数字是 6。',...different?{channelId:'other-fixture',conversationId:'correct-room'}:{},...mode==='other-actor'||self?{senderId:'bob'}:{}}))
 await h.service.whenIdle()
 const results=h.results.filter(isCorrection)
 assert.equal(results.length,2)
 if(mode==='other-actor'||mode==='self-foreign'){
  assert.equal(calls.length,0)
  assert.match(JSON.stringify(results[0].result),/CHANNEL_CORRECTION_SOURCE_MISMATCH/)
 }else{
  assert.equal(calls.length,1,JSON.stringify(results))
  assert.equal(calls[0].request.messageId,'visible-1')
 }
 if(unknown){
  assert.match(JSON.stringify(results[0].result),/CHANNEL_CORRECTION_UNCONFIRMED/)
  assert.match(JSON.stringify(results[1].result),/CHANNEL_CORRECTION_RECONCILE_REQUIRED/)
 }
 if(mode==='edit')assert.ok(results.every(row=>!row.result.isError))
 if(mode==='recall'||mode==='self-recall'){
  for(const row of results)assert.deepEqual(row.result.value,{state:'recalled',notificationId:oldId})
  assert.equal(calls[0].request.action,'recall')
  assert.equal(calls[0].request.text,undefined)
 }
 assert.equal(h.sent.length,resend?2:1)
 if(resend){
  assert.equal(h.sent.at(-1).channelId,self?'resident-fixture':'other-fixture');assert.equal(h.sent.at(-1).text,'正确数字是 6。')
  assert.equal(h.sent.at(-1).replyToMessageId,undefined)
  if(self)assert.deepEqual(h.sent.at(-1).recipientIds,h.sent[0].recipientIds)
 }
})

test('Router finds its reply by content in another connected group for the same requester',{timeout:nativeTestTimeout(60000)},async t=>{
 let h,oldId
 const calls=[],queries=[]
 h=await residentRouterHost(t,body=>{
  const event=requestEnvelope(body,'Router 请求：')?.events.find(row=>row.source)
  if(!event)return {text:'Idle'}
  const source=event.source,id=source.messageId,last=body.messages.at(-1),result=h.results.at(-1)
  const identity={sourceId:source.sourceId,messageVersion:source.version}
  if(last?.role!=='tool'){
   if(id==='original')return {tool:'resident_router_reply',args:{...identity,operationId:'old-cross-recall',text:'旧方案需要补蓝色样本，请不要再用。'}}
   return {tool:'resident_lookup',args:{reply:{connectedRecall:{...identity,keyword:'补蓝色样本'}}}}
  }
  if(result?.name==='resident_delegate'&&result.args?.kind==='lookup'&&result.args.lookup?.reply){
   const rows=result.result.value.result.reply.rows
   queries.push({id,rows})
   if(rows.length===1)return correct({...identity,notificationId:rows[0].notificationId,action:'recall'})
  }
  if(result?.name==='resident_router_settle')return {text:'Settled'}
  return {tool:'resident_router_settle',args:{operationId:'settle:'+event.id,eventIds:[event.id],noTaskDispositions:[{eventId:event.id,sourceQuote:source.text,outcome:id==='original'?'handled-inline':'context-only',reason:'Processed.'}]}}
 },{config:{globalRouter:true},readback:async envelope=>({messageId:'visible-1',conversationId:envelope.conversationId,visible:true}),channelIds:['resident-fixture','other-fixture'],correctionTransport:{
  correctionIdentity:()=> 'test-bot',readCorrectionTarget:async()=>true,
  correctMessage:async(envelope,_notice,request)=>{
   calls.push({envelope,request})
   return {messageId:request.messageId,conversationId:envelope.conversationId,recalled:true}
  }
 }})
 await h.receive(channelMessage('original',{text:'原问题'}));await h.service.whenIdle()
 const [old]=await h.query('notification.list');oldId=old.id
 assert.equal(old.state,'delivered')
 assert.equal(old.receipt.conversationId,'shared-room')
 const target={channelId:'other-fixture',conversationId:'correct-room',text:'请撤回另一个群里让补蓝色样本的旧消息。'}
 await h.receive(channelMessage('unauthorized',{...target,senderId:'bob'}));await h.service.whenIdle()
 assert.deepEqual(queries[0],{id:'unauthorized',rows:[]})
 await h.receive(channelMessage('authorized',target));await h.service.whenIdle()
 const [candidate]=queries[1].rows
 assert.equal(candidate.notificationId,oldId)
 assert.equal(candidate.state,'delivered')
 assert.doesNotMatch(JSON.stringify(candidate),/补蓝色样本|text/)
 assert.equal(calls.length,1)
 assert.equal(calls[0].request.messageId,'visible-1')
 assert.equal(h.results.find(isCorrection).result.value.state,'recalled')
 assert.equal(h.sent.length,1)
})

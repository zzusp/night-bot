import assert from 'node:assert/strict'
import test from 'node:test'
import {createLookupConversations} from '../src/channels/lookup-conversation.js'

test('a Control request retires immediately and new requests do not inherit old context',async()=>{
 const retired=[]
 const conversations=createLookupConversations({retire:id=>retired.push(id)})
 try{
  const read=({selection,focus})=>[selection.taskId??null,focus??null]
  const first=await conversations.turn('scope-a',{taskId:'task-a',focus:'the earlier plan'},read)
  assert.deepEqual(first.result,['task-a','the earlier plan'])
  assert.deepEqual(retired,[first.lookupSessionId])
  await assert.rejects(conversations.turn('scope-a',{lookupSessionId:first.lookupSessionId},read,{requireExisting:true}),{code:'CONTROL_SESSION_UNAVAILABLE'})
  const fresh=await conversations.turn('scope-a',{lookupSessionId:first.lookupSessionId,taskId:'task-b'},read)
  assert.notEqual(fresh.lookupSessionId,first.lookupSessionId)
  assert.deepEqual(fresh.result,['task-b',null])
  assert.deepEqual(retired,[first.lookupSessionId,fresh.lookupSessionId])
 }finally{await conversations.close()}
})

test('an existing Control accepts same-scope peer input only while it has work',async()=>{
 const retired=[],calls=[]
 const conversations=createLookupConversations({retire:id=>retired.push(id)})
 const started=Promise.withResolvers(),finish=Promise.withResolvers()
 const first=conversations.turn('scope-a',{taskId:'task-a'},async({sessionId})=>{
  calls.push('start')
  started.resolve(sessionId)
  await finish.promise
  calls.push('first receipt')
  return 'first'
 })
 const lookupSessionId=await started.promise
 const append={requireExisting:true}
 try{
  await assert.rejects(conversations.turn('scope-b',{lookupSessionId},()=>assert.fail('cross-scope append'),append),{code:'CONTROL_SESSION_UNAVAILABLE'})
  const peer=conversations.turn('scope-a',{lookupSessionId},({sessionId})=>{
   assert.equal(sessionId,lookupSessionId)
   calls.push('peer receipt')
   return 'peer'
  },append)
  assert.deepEqual(calls,['start'])
  finish.resolve()
  assert.deepEqual(await first,{lookupSessionId,result:'first'})
  assert.deepEqual(await peer,{lookupSessionId,result:'peer'})
  assert.deepEqual(calls,['start','first receipt','peer receipt'])
  assert.deepEqual(retired,[lookupSessionId])
  await assert.rejects(conversations.turn('scope-a',{lookupSessionId},()=>assert.fail('closed Control'),append),{code:'CONTROL_SESSION_UNAVAILABLE'})
 }finally{finish.resolve();await conversations.close()}
})

test('failed requests are retired and disposal failures do not hide receipts',async()=>{
 const retired=[],errors=[]
 const broken=Error('disposal failed')
 const conversations=createLookupConversations({retire:id=>{retired.push(id);throw broken},onRetireError:error=>errors.push(error)})
 try{
  const expected=Error('operation failed')
  let failedId
  await assert.rejects(conversations.turn('scope-a',{},({sessionId})=>{failedId=sessionId;throw expected}),expected)
  assert.deepEqual(retired,[failedId])
  const succeeded=await conversations.turn('scope-a',{lookupSessionId:failedId},()=>({status:'accepted',receiptId:'actual'}))
  assert.notEqual(succeeded.lookupSessionId,failedId)
  assert.deepEqual(succeeded.result,{status:'accepted',receiptId:'actual'})
  assert.deepEqual(retired,[failedId,succeeded.lookupSessionId])
  assert.deepEqual(errors,[broken,broken])
 }finally{await conversations.close()}
})

test('shutdown drains the admitted operation and does not start the queued operation',async()=>{
 const retired=[]
 const conversations=createLookupConversations({retire:id=>retired.push(id)})
 const started=Promise.withResolvers(),finish=Promise.withResolvers()
 const calls=[]
 const executing=conversations.turn('scope-a',{taskId:'task-a'},async({sessionId})=>{
  calls.push('start')
  started.resolve(sessionId)
  await finish.promise
  calls.push('commit')
  return 'durable'
 })
 const lookupSessionId=await started.promise
 const queued=conversations.turn('scope-a',{lookupSessionId},()=>{calls.push('unexpected')},{requireExisting:true})
 const rejected=assert.rejects(queued,{code:'ROUTER_LOOKUP_CLOSED'})
 const closure=conversations.close()
 assert.ok(closure instanceof Promise,'shutdown must return an awaitable drain')
 assert.equal(conversations.close(),closure)
 await assert.rejects(conversations.turn('scope-a',{},()=>null),{code:'ROUTER_LOOKUP_CLOSED'})
 assert.deepEqual(calls,['start'])
 let drained=false
 void closure.then(()=>{drained=true})
 await new Promise(setImmediate)
 assert.equal(drained,false)
 finish.resolve()
 assert.equal((await executing).result,'durable')
 await rejected
 await closure
 assert.deepEqual(calls,['start','commit'])
 assert.deepEqual(retired,[lookupSessionId])
})

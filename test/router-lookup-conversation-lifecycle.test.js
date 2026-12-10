import assert from 'node:assert/strict'
import test from 'node:test'
import {createLookupConversations} from '../src/channels/lookup-conversation.js'

test('a lookup keeps context within the same scope and refreshes five minutes on completion',async()=>{
 let time=0
 const conversations=createLookupConversations({now:()=>time})
 try{
  const read=({selection})=>selection.taskId??null
  const a=await conversations.turn('scope-a',{taskId:'task-a'},read)
  time=299_999
  const resumed=await conversations.turn('scope-a',{lookupSessionId:a.lookupSessionId},read)
  assert.deepEqual(resumed,a)
  const unrelated=await conversations.turn('scope-b',{lookupSessionId:a.lookupSessionId},read)
  await assert.rejects(conversations.turn('scope-b',{lookupSessionId:a.lookupSessionId},read,{requireExisting:true}),{code:'CONTROL_SESSION_UNAVAILABLE'})
  assert.notEqual(unrelated.lookupSessionId,a.lookupSessionId)
  assert.equal(unrelated.result,null)
  time=599_999
  await assert.rejects(conversations.turn('scope-a',{lookupSessionId:a.lookupSessionId},read,{requireExisting:true}),{code:'CONTROL_SESSION_UNAVAILABLE'})
  const fresh=await conversations.turn('scope-a',{lookupSessionId:a.lookupSessionId},read)
  assert.notEqual(fresh.lookupSessionId,a.lookupSessionId)
  assert.equal(fresh.result,null)
 }finally{await conversations.close()}
})

test('shutdown drains the admitted operation and does not start the queued operation',async()=>{
 const conversations=createLookupConversations()
 const read=()=>null
 const a=await conversations.turn('scope-a',{taskId:'task-a'},read)
 const started=Promise.withResolvers(),finish=Promise.withResolvers()
 const calls=[]
 const executing=conversations.turn('scope-a',{lookupSessionId:a.lookupSessionId},async()=>{
  calls.push('start')
  started.resolve()
  await finish.promise
  calls.push('commit')
  return 'durable'
 })
 await started.promise
 const queued=conversations.turn('scope-a',{lookupSessionId:a.lookupSessionId},()=>{calls.push('unexpected')})
 const rejected=assert.rejects(queued,{code:'ROUTER_LOOKUP_CLOSED'})
 const closure=conversations.close()
 assert.ok(closure instanceof Promise,'shutdown must return an awaitable drain')
 assert.equal(conversations.close(),closure)
 await assert.rejects(conversations.turn('scope-a',{},read),{code:'ROUTER_LOOKUP_CLOSED'})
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
 const restarted=createLookupConversations()
 try{
  const fresh=await restarted.turn('scope-a',{lookupSessionId:a.lookupSessionId},({selection})=>selection.taskId??null)
  assert.notEqual(fresh.lookupSessionId,a.lookupSessionId)
  assert.equal(fresh.result,null)
  assert.deepEqual(calls,['start','commit'])
 }finally{await restarted.close()}
})

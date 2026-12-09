import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdir,writeFile,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createFixerIngress,apply as applyFixer,validateConfig} from '../packages/fixer/index.js'
import {residentRouterHost,eventually} from './fixtures/resident-router-host.js'
import {channelPluginRows} from '../src/channels/loader.js'
import {fileURLToPath} from 'node:url'

const reasonList=['turn','returned','awaited','chase','escalate','escalate_wait']
const item=(ref,reason)=>({id:Number(ref.slice(3)),ref,title:'A real task',reason,updated_at:'2026-12-01T00:00:00Z',last_record:{from:'Alice',at:'2026-12-01T00:00:00Z',body:'handoff'},stages:[{spent_seconds:1}]})
async function platform(t){
  let items=[],member=7,status=200;const requests=[]
  const server=createServer((req,res)=>{
    requests.push({url:req.url,authorization:req.headers.authorization})
    if(status!==200){res.writeHead(status);return res.end()}
    if(req.headers.authorization!=='Bearer fixture-token'){res.writeHead(401);return res.end()}
    res.setHeader('content-type','application/json')
    if(req.url==='/api/me')res.end(JSON.stringify({member:{id:member,name:'agent'}}))
    else if(req.url==='/api/ready')res.end(JSON.stringify(items))
    else {res.writeHead(404);res.end()}
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  return {url:`http://127.0.0.1:${server.address().port}`,requests,setItems:v=>items=v,setMember:v=>member=v,setStatus:v=>status=v}
}
async function credentials(h){const root=h.host.ctx.runtimePaths.secrets;await mkdir(join(root,'fixer'),{recursive:true});await writeFile(join(root,'fixer','token'),'fixture-token',{mode:0o600})}

test('Fixer ready reaches the real durable Router inbox once, with crash and restart recovery',{timeout:60000},async t=>{
  const api=await platform(t),h=await residentRouterHost(t,()=>({text:'verified'}),{channelIds:['fixer-test']});await credentials(h)
  const delivered=[],sourceIds=[];let crash=true
  const ingress=()=>createFixerIngress({channels:{receive:async input=>{delivered.push(structuredClone(input));const result=await h.receive(input);sourceIds.push(result.sourceId);if(crash){crash=false;throw Error('simulated crash after inbox commit')}return result}},paths:h.host.ctx.runtimePaths,channelId:'fixer-test',server:api.url,tokenFile:'fixer/token'})
  const rows=reasonList.map((reason,index)=>item('FX-'+(index+1),reason));api.setItems(rows)
  await assert.rejects(ingress().poll(),/simulated crash/)
  const first=delivered[0]
  await h.restart()
  await ingress().poll()
  assert.deepEqual(delivered[1],first)
  assert.equal(sourceIds[0],sourceIds[1])
  assert.equal((await h.query('source.get',{sourceId:sourceIds[0]})).text,first.text)
  assert.deepEqual(delivered.slice(1).map(row=>row.platformFlags.fixerReason),reasonList)
  for(const envelope of delivered.slice(1)){
    const group=h.host.ctx.channels.identity(envelope).sessionId
    const projected=h.residentStore.getGroup(group).messages.filter(message=>message.messageId===envelope.messageId)
    assert.equal(projected.length,1)
    const snapshot=JSON.parse(projected[0].text)
    assert.equal(snapshot.reason,envelope.platformFlags.fixerReason)
    assert.ok(snapshot.reasonMeaning)
  }
  await ingress().poll();assert.equal(delivered.length,7)
  rows[0].stages[0].spent_seconds=100;await ingress().poll();assert.equal(delivered.length,7)
  api.setStatus(403);await assert.rejects(ingress().poll(),/FIXER_HTTP_403/);api.setStatus(200)
  api.setItems([{...rows[0],reason:'unknown'}]);await assert.rejects(ingress().poll(),/FIXER_READY_INVALID/);api.setItems(rows)
  await ingress().poll();assert.equal(delivered.length,7)
  api.setItems(rows.slice(1));await ingress().poll();api.setItems(rows);await ingress().poll()
  assert.equal(delivered.length,8);assert.notEqual(delivered[7].messageId,first.messageId)
  api.setMember(8);await assert.rejects(ingress().poll(),/FIXER_IDENTITY_CHANGED/);assert.equal(delivered.length,8)
  const state=JSON.parse(await readFile(join(h.host.ctx.runtimePaths.state,'channels','fixer', (await import('node:crypto')).createHash('sha256').update('fixer-test').digest('hex')+'.json'),'utf8'))
  assert.equal(state.pending,undefined);assert.equal(api.requests.every(r=>r.authorization==='Bearer fixture-token'),true)
})

test('enabled plugin starts on application readiness and admits an authenticated snapshot',{timeout:60000},async t=>{
  const api=await platform(t),h=await residentRouterHost(t,()=>({text:'verified'}),{channelIds:[]});await credentials(h)
  api.setItems([item('FX-1','turn')])
  await h.host.ctx.plugin({inject:['channels','runtimePaths'],apply:ctx=>applyFixer(ctx,{enabled:true,channelId:'fixer-live',server:api.url,tokenFile:'fixer/token',pollIntervalMs:60000})})
  await h.host.ctx.parallel('night/ready',{})
  await eventually(()=>[...h.host.ctx.channels.contexts.values()].some(c=>c.channelId==='fixer-live'),'Fixer admission')
  const context=[...h.host.ctx.channels.contexts.values()].find(c=>c.channelId==='fixer-live')
  const session=[...h.host.ctx.channels.contexts.entries()].find(([,c])=>c===context)[0]
  await eventually(()=>h.residentStore.getGroup(session)?.messages.length===1,'durable Fixer source')
  assert.equal(JSON.parse(h.residentStore.getGroup(session).messages[0].text).reason,'turn')
})

test('a disappearance survives failure while delivering another item',{timeout:60000},async t=>{
  const api=await platform(t),h=await residentRouterHost(t,()=>({text:'verified'}),{channelIds:['fixer-test']});await credentials(h)
  const delivered=[];let fail=false
  const ingress=createFixerIngress({channels:{receive:async input=>{if(fail){fail=false;throw Error('inbox unavailable')}delivered.push(input);return h.receive(input)}},paths:h.host.ctx.runtimePaths,channelId:'fixer-test',server:api.url,tokenFile:'fixer/token'})
  const a=item('FX-1','turn'),b=item('FX-2','turn')
  api.setItems([a]);await ingress.poll()
  api.setItems([b]);fail=true;await assert.rejects(ingress.poll(),/inbox unavailable/)
  api.setItems([a,b]);await ingress.poll()
  assert.equal(delivered.length,3)
  assert.notEqual(delivered[0].messageId,delivered[2].messageId)
  assert.equal(JSON.parse(delivered[2].text).task.ref,a.ref)
})

test('Fixer config rejects unsafe URLs and tokens outside the secrets directory',async()=>{
  assert.throws(()=>validateConfig({server:'http://example.com',tokenFile:'token'}),/FIXER_CONFIG_INVALID/)
  assert.throws(()=>validateConfig({server:'https://user:pass@example.com',tokenFile:'token'}),/FIXER_CONFIG_INVALID/)
  assert.throws(()=>validateConfig({server:'https://example.com',tokenFile:'/tmp/token'}),/FIXER_CONFIG_INVALID/)
})

test('Docker build context and runtime include the Fixer plugin',async()=>{
  const root=new URL('../',import.meta.url)
  const ignore=await readFile(new URL('.dockerignore',root),'utf8')
  const dockerfile=await readFile(new URL('Dockerfile',root),'utf8')
  for(const file of ['index.js','night-channel.json'])assert.ok(ignore.split(/\r?\n/).includes('!packages/fixer/'+file))
  assert.ok(ignore.split(/\r?\n/).includes('!packages/fixer/'))
  assert.ok(dockerfile.split(/\r?\n/).includes('COPY packages/fixer/index.js packages/fixer/night-channel.json ./packages/fixer/'))
})

test('plugin is discovered and enabled through the standard loader',async()=>{
  const root=fileURLToPath(new URL('..',import.meta.url))
  const rows=await channelPluginRows({channelPluginDirs:['packages'],channelPlugins:[{type:'fixer',channelId:'fixer-test',enabled:true,config:{server:'https://fixer.example',tokenFile:'fixer/token'}}]}, {installRoot:root})
  assert.equal(rows.length,1);assert.equal(rows[0].config.channelId,'fixer-test');assert.equal(rows[0].config.pollIntervalMs,60000)
})

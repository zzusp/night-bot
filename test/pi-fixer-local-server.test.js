import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createServer} from 'node:net'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {residentRouterHost} from './fixtures/resident-router-host.js'
import {createFixerIngress} from '../packages/fixer/index.js'

test('local official Fixer server produces a real ready snapshot accepted by the Router',{skip:!process.env.FIXER_TEST_BIN,timeout:60000},async t=>{
  const temp=await mkdtemp(join(tmpdir(),'night-fixer-server-'))
  const socket=createServer();await new Promise(r=>socket.listen(0,'127.0.0.1',r));const port=socket.address().port;await new Promise(r=>socket.close(r))
  const processChild=spawn(process.env.FIXER_TEST_BIN,['serve','--data',temp,'--listen','127.0.0.1:'+port],{stdio:['ignore','pipe','pipe']})
  t.after(async()=>{processChild.kill('SIGTERM');await new Promise(r=>processChild.exitCode!==null||processChild.signalCode!==null?r():processChild.once('exit',r));await rm(temp,{recursive:true,force:true})})
  const lines=createInterface({input:processChild.stderr});let setupToken
  const timeout=setTimeout(()=>processChild.kill('SIGTERM'),10000)
  try{for await(const line of lines){const match=line.match(/setup\?token=([^\s]+)/);if(match){setupToken=match[1];break}}}finally{clearTimeout(timeout)}
  assert.ok(setupToken,'local setup token was emitted')
  const url='http://127.0.0.1:'+port
  let cookie
  async function post(path,body){
    const res=await fetch(url+path,{method:'POST',headers:{'content-type':'application/json',...cookie?{cookie}:{}},body:JSON.stringify(body)})
    assert.equal(res.ok,true,path+' HTTP '+res.status)
    cookie??=res.headers.get('set-cookie')?.split(';')[0]
    return res.json()
  }
  await post('/api/setup',{token:setupToken,name:'Local Test Admin'})
  const token=(await post('/api/me/tokens',{label:'local test'})).token
  await post('/api/projects',{name:'sandbox',owner:'Local Test Admin'})
  await post('/api/tasks',{project:'sandbox',title:'Actual Fixer task',to:'Local Test Admin'})
  const h=await residentRouterHost(t,()=>({text:'verified'}),{channelIds:['fixer-test']})
  const secrets=h.host.ctx.runtimePaths.secrets;await mkdir(join(secrets,'fixer'),{recursive:true});await writeFile(join(secrets,'fixer','token'),token,{mode:0o600})
  const receipts=[]
  const ingress=createFixerIngress({channels:{receive:async envelope=>{const receipt=await h.receive(envelope);receipts.push({envelope,receipt});return receipt}},paths:h.host.ctx.runtimePaths,channelId:'fixer-test',server:url,tokenFile:'fixer/token'})
  const result=await ingress.poll();assert.equal(result.items,1);assert.equal(receipts.length,1)
  assert.equal(JSON.parse(receipts[0].envelope.text).reason,'turn')
  assert.equal((await h.query('source.get',{sourceId:receipts[0].receipt.sourceId})).text,receipts[0].envelope.text)
  await ingress.poll();assert.equal(receipts.length,1)
})

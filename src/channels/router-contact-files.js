import {createReadTool,createWriteTool,createEditTool} from '@earendil-works/pi-coding-agent'
import {join,resolve} from 'node:path'
import {atomicWrite,failure,readRegular} from '../runtime/files.js'
import {reportToolEffect} from '../runtime/tool-effect-feedback.js'
import {pathSafe} from '../memory/skill-inventory.js'

const prefix='contacts/'
const factories={read:createReadTool,write:createWriteTool,edit:createEditTool}

export function routerContactFiles(paths){
 const parent=paths.data??paths.state,root=join(parent,'contacts')
 const matches=path=>typeof path==='string'&&path.startsWith(prefix)
 const execute=async(kind,{path,indexSummary:_indexSummary,...args},exec)=>{
  const file=path.slice(prefix.length)
  if(!/^(?:index\.md|people\/[\p{L}\p{N}_-]+\.md)$/u.test(file))throw reportToolEffect(failure('CONTACT_FILE_PATH_INVALID'),'not-executed')
  const target=resolve(root,file)
  let committed=false
  const check=async()=>{exec.signal.throwIfAborted();await pathSafe(target,root,parent)}
  const read=async()=>{
   await check()
   const text=await readRegular(target)
   if(text===undefined)throw Object.assign(new Error('Contact file not found: '+path),{code:'ENOENT'})
   return Buffer.from(text)
  }
  const write=async(_file,text)=>{await check();await atomicWrite(target,text);committed=true}
  const operations=kind==='read'?{access:check,readFile:read,detectImageMimeType:async()=>undefined}
    :kind==='write'?{mkdir:check,writeFile:write}:{access:check,readFile:read,writeFile:write}
  const token='contact.md'
  try{
   const result=await factories[kind](root,{operations}).execute(exec.callId,{...args,path:token},exec.signal,undefined,{cwd:root,model:exec.agent?.piSession?.model})
   const text=result.content.filter(block=>block.type==='text').map(block=>block.text.replaceAll(token,path)).join('\n')
   return kind==='read'?{kind:'night-router-contact-file',text,view:{entries:[]}}:reportToolEffect({text},'confirmed')
  }catch(error){
   throw reportToolEffect(error,committed?'confirmed':error.committed?'unknown':'not-executed')
  }
 }
 return {matches,execute}
}

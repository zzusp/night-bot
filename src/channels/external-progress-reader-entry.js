import {containsSecret} from '../memory/format.js'

process.once('message',async({module,options,input})=>{
 try {
   const {readExternalProgress}=await import(module)
   const result=await readExternalProgress(input,options)
   const safe=(value,max)=>typeof value==='string'&&value.length<=max&&value.trim()&&!containsSecret(value)
   process.send(result?.complete===true&&safe(result.cursor,400)&&safe(result.evidence,1800)
     ?{complete:true,cursor:result.cursor,evidence:result.evidence}:{complete:false})
 }catch{
   process.exitCode=1
   process.disconnect()
 }
})

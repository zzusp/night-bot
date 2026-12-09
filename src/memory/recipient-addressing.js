import {containsSecret} from './format.js'
import {memoryScope} from './scope.js'

const categories=['人员','contacts']

// Project only the matching clause from the shared index, not the other
// person's details in the same record. This is wording evidence, not identity.
export async function recipientAddressingMemory(store,displayNames){
 const names=[...new Set(displayNames.filter(name=>typeof name==='string').map(name=>name.trim()).filter(name=>name.length>=2&&name.length<=80))].slice(0,4)
 if(!store||!names.length)return []
 try{
  const scope=memoryScope({actorId:'host'})
  const indices=await Promise.all(categories.map(topic=>store.index(scope,{topic,renderMarkdown:false})))
  const rows=indices.flatMap(({entries=[]})=>entries).filter(row=>!row.subject&&!row.instructionScope)
  return (await Promise.all(names.map(async name=>{
   const clues=new Map()
   for(const row of rows){
    const {summary}=row
    if(typeof summary!=='string'||containsSecret(summary))continue
    for(const part of summary.split(/[。；;，,\n]/u)){
     const clause=part.trim()
     if(!clause.startsWith(name)||clause.length>96)continue
     if(!/^(?:(?:日常|通常|平时)?(?:常称为|称为|称作|叫作|叫|的称呼[是为：:]?)|(?:\s+)(?:goes by|prefers to be called)\s+)/iu.test(clause.slice(name.length)))continue
     clues.set(clause,row)
    }
   }
   if(clues.size!==1)return null
   const [[evidence,row]]=clues
   try{
    const {entries:[entry]}=await store.read(scope,{path:row.path,includeSources:false})
    return entry?.id===row.id&&entry.revision===row.revision&&!entry.subject&&!entry.instructionScope
      &&typeof entry.text==='string'&&entry.text.includes(evidence)?{name,evidence}:null
   }catch{return null}
  }))).filter(Boolean)
 }catch{return []}
}

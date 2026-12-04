
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {hash} from '../src/memory/format.js'
import {migrateKnowledgeToMemory} from '../src/memory/knowledge-migration.js'
import {MarkdownMemoryStore} from '../src/memory/store.js'
import {routerMemoryRead} from '../src/memory/router-read.js'
import {openSharedResources} from '../src/shared-resources/store.js'

const scope={kind:'bot',id:hash('bot:shared'),actor:hash('test')}
async function setup(t){
 const root=await mkdtemp(join(tmpdir(),'knowledge-migration-'))
 t.after(()=>rm(root,{recursive:true,force:true}))
 await mkdir(join(root,'data/state'),{recursive:true})
 const path=join(root,'data/state/shared-resources.sqlite')
 const original=Buffer.from('# Fixture attachment\n')
 const store=openSharedResources({dbPath:path,instanceId:'fixture'})
 const actor={actorId:'operator',conversationId:'scope'}
 const result=store.execute(actor,{action:'import',name:'Fixture knowledge',fileName:'fixture.md',indexPath:['Projects','Fixture']},{source:{kind:'fixture'},operation:'import-fixture',file:{size:original.length,*chunks(){yield original}}}).result
 store.execute(actor,{action:'publish',kind:'knowledge',name:'Technical note',indexPath:['Engineering'],body:'Fact paragraph one.\n\nFact paragraph two.'},{source:{kind:'fixture',sourceId:'current-fact',version:1},operation:'publish-fixture'})
 store.close()
 return {root,path,original,result}
}
test('dry run leaves sources and memory untouched; apply preserves exact text, byte identity and two navigation indexes',async t=>{
 const {root,path,original,result}=await setup(t)
 const first=await migrateKnowledgeToMemory(root)
 assert.deepEqual([first.knowledge,first.files,first.memoryEntries],[2,1,2])
 await assert.rejects(readFile(join(root,'data/memory/v2/bot/index.md')),{code:'ENOENT'})
 await assert.rejects(migrateKnowledgeToMemory(root,{apply:true,expectedDigest:'f'.repeat(64)}),/SOURCE_CHANGED/)
 const applied=await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:first.sourceDigest})
 assert.equal(applied.status,'applied')
 const again=await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:first.sourceDigest})
 assert.equal(again.sourceDigest,first.sourceDigest)
 const store=new MarkdownMemoryStore(join(root,'data/memory')),dir=store.directory(scope)
 const index=await store.index(scope)
 assert.equal(index.entries.length,2)
 assert.doesNotMatch(index.markdown,/\/entries\//)
 assert.match(index.markdown,/index\.md/)
 const migrated=index.entries.find(row=>row.title==='Fixture knowledge')
 const record=(await store.read(scope,{path:migrated.path})).entries[0]
 assert.equal(record.migration.id,result.id)
 assert.match(record.text,/fixture\.md/)
 assert.deepEqual(await readFile(join(dir,'materials',hash(original)+'.md')),original)
 const read=routerMemoryRead({store,scope:async()=>scope})
 const view=await read.execute({path:'memory/materials/'+hash(original)+'.md'},{callId:'fixture',agent:{piSession:{model:{input:['text']}}}})
 assert.equal(view.text,original.toString())
 assert.equal(view.view.revision,index.revision)
 assert.deepEqual(view.view.entries,[{id:record.id}])
 const before=new DatabaseSync(path,{readOnly:true})
 try{assert.equal(before.prepare('SELECT count(*) AS n FROM shared_items').get().n,3)}finally{before.close()}
 await writeFile(join(dir,'materials',hash(original)+'.md'),'bad bytes')
 await assert.rejects(migrateKnowledgeToMemory(root,{apply:true,expectedDigest:first.sourceDigest}),/FILE_TARGET_INVALID|FILE_TARGET_CHANGED/)
 await assert.rejects(read.execute({path:'memory/materials/'+hash(original)+'.md'},{callId:'fixture',agent:{piSession:{model:{input:['text']}}}}),/EVOLUTION_VERSION_STALE/)
 await writeFile(join(dir,'materials',hash(original)+'.md'),original)
 const renamed=await store.remember(scope,{topic:migrated.topic,key:migrated.key,title:'Renamed without replacing data',expectedRevision:1,source:{messageId:'rename',sessionId:'fixture'}})
 assert.equal((await store.readMaterial(scope,'materials/'+hash(original)+'.md')).revision,renamed.revision)
 await store.forget(scope,{topic:migrated.topic,key:migrated.key,source:{messageId:'forget',sessionId:'fixture'}})
 await assert.rejects(store.readMaterial(scope,'materials/'+hash(original)+'.md'),/MEMORY_INDEX_LINK_INVALID/)
 assert.deepEqual(await readFile(join(dir,'materials',hash(original)+'.md')),original)
})

test('withdrawn publication sources stay out of shared memory while original audit is retained',async t=>{
 const {root}=await setup(t)
 const ledger=new DatabaseSync(join(root,'data/state/tasks.sqlite'))
 try{
  ledger.exec('CREATE TABLE dynamic_sources(id TEXT PRIMARY KEY, body TEXT NOT NULL)')
  ledger.prepare('INSERT INTO dynamic_sources VALUES(?,?)').run('current-fact',JSON.stringify({version:1,groupId:'fixture',messageId:'fact',retracted:true}))
 }finally{ledger.close()}
 const proposed=await migrateKnowledgeToMemory(root)
 assert.equal(proposed.withheldSourceVersions,1)
 assert.equal(proposed.memoryEntries,1)
 await migrateKnowledgeToMemory(root,{apply:true,expectedDigest:proposed.sourceDigest})
 const store=new MarkdownMemoryStore(join(root,'data/memory'))
 const choices=await store.index(scope)
 assert.deepEqual(choices.entries.map(row=>row.title),['Fixture knowledge'])
})

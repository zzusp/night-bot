export function watchForModelStall(stallMs=600_000){
 const controller=new AbortController(),tools=new Set()
 let timer
 const refresh=()=>{
  if(tools.size){clearTimeout(timer);timer=undefined;return}
  if(controller.signal.aborted)return
  if(timer)timer.refresh()
  else timer=setTimeout(()=>controller.abort(Object.assign(new Error('Model output stalled'),{code:'MODEL_OUTPUT_STALLED'})),stallMs).unref()
 }
 const output=event=>{
  if(['text_delta','thinking_delta','toolcall_delta'].includes(event?.type))refresh()
 }
 refresh()
 return {
  signal:controller.signal,
  observe(event){
   if(event.type==='tool_execution_start'){tools.add(event.toolCallId);refresh()}
   else if(event.type==='tool_execution_end'){tools.delete(event.toolCallId);refresh()}
   else if(event.type==='message_update'&&event.message?.role==='assistant')output(event.assistantMessageEvent)
  },
  output,
  close(){clearTimeout(timer)},
 }
}

export async function readModelUntilIdle(signal,open,stallMs){
 const stall=watchForModelStall(stallMs)
 const active=AbortSignal.any([signal,stall.signal])
 try{
  active.throwIfAborted()
  const stream=await open(active)
  for await(const event of stream){active.throwIfAborted();stall.output(event)}
  const result=await stream.result()
  active.throwIfAborted()
  return result
 }finally{stall.close()}
}

export const modelFanoutConcurrency=16
export async function mapModelFanout(items,signal,run){
 const results=[]
 let next=0
 await Promise.all(Array.from({length:Math.min(items.length,modelFanoutConcurrency)},async()=>{
  while(!signal.aborted&&next<items.length){const index=next++;results[index]=await run(items[index],index)}
 }))
 return results
}

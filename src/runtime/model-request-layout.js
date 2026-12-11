const xmlDataEscape={'<':'\\u003c','>':'\\u003e','&':'\\u0026'}

export function layoutModelText(text,section,goal){
  return [{type:'text',text:(goal?'<turn_goal>'+goal+'</turn_goal>\n':'')+'<'+section+'>'},
    {type:'text',text:text.replace(/[<>&]/g,char=>xmlDataEscape[char])},
    {type:'text',text:'</'+section+'>'}]
}

export function layoutModelPacketMessages(messages,describe){
  return messages.map(message=>{
    if(message.role!=='custom'||message.customType!=='night.business-input')return message
    const section=describe(message)
    if(!section)return message
    const blocks=typeof message.content==='string'?[{type:'text',text:message.content}]:message.content
    if(!Array.isArray(blocks))return message
    let changed=false
    const content=blocks.flatMap(block=>{
      if(block?.type!=='text')return [block]
      const goal=typeof section.goal==='function'?section.goal(block.text):section.goal
      if(!goal)return [block]
      changed=true
      const [open,data,close]=layoutModelText(block.text,section.current?'current_events':'history_reference',section.current?goal:undefined)
      return [open,{...block,text:data.text},close]
    })
    return changed?{...message,content}:message
  })
}

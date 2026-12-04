import type {Context} from '@deepseek-ai/cordis';
import {createDeveloperMessage,createUserMessage} from '@deepseek-ai/dsh-llm';

const HOST_NOTICE_SOURCES=new Set(['time-context','model-selection','working-directory']);
const RECENT_ATTACHMENTS_PREFIX='Recent attachments in this session (newest first; select according to the user request and use tools to read actual content): ';

/** Keep channel prompts free of host-injected runtime notices and redundant attachment preambles. */
export function installBotPromptFilters(ctx:Context):()=>void {
  const notice=ctx.on('agent/pre-step',async({signal},next)=>{
    const result=await next();if(result.kind==='reject'||signal.aborted)return result;
    const messages=result.messages.flatMap(message=>{
      const source=message.source,content=message.content,last=content.at(-1);
      // Host model selection is bound per Agent through the native model service.
      if(source!==undefined&&HOST_NOTICE_SOURCES.has(source.kind))return [];
      if(source?.kind==='user'&&content.length>1&&last?.type==='text'&&last.text.startsWith(RECENT_ATTACHMENTS_PREFIX))return [{...message,content:content.slice(0,-1)}];
      return [message];
    });
    return {...result,messages};
  },{prepend:true});
  // Replace restored host additions in the active surface once, so a resumed
  // session stops replaying them without touching the append-only source log.
  const request=ctx.on('agent/request',async({agent,turn,step},next)=>{
    const result=await next();
    for(const seq of [...agent.session.surface.nodes]){
      const event=agent.session.eventAt(seq);if(event?.type!=='user/message')continue;
      const source=event.data.source,content=event.data.content,last=content.at(-1);
      const intent={surfaceOp:{op:'replace' as const,startSeq:seq,endSeq:seq},sourceEventSeqs:[seq]};
      if(HOST_NOTICE_SOURCES.has(source.kind)){
        agent.session.append('developer/message',{turn,step,message:createDeveloperMessage({source,content:[]})},intent);
      }else if(source.kind==='user'&&content.length>1&&last?.type==='text'&&last.text.startsWith(RECENT_ATTACHMENTS_PREFIX)){
        agent.session.append('user/message',createUserMessage({source,content:content.slice(0,-1)}),intent);
      }
    }
    return result;
  },{prepend:true});
  return()=>{request();notice();};
}

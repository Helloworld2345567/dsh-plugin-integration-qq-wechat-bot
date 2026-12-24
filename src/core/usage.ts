import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';

export const usageKinds=['agent','subagent','compaction','media','progress','session-title'] as const;
export type UsageKind=typeof usageKinds[number];
export type UsageOrigin='chat'|'direct'|'scheduled'|'proactive'|'command';
export interface UsageTask {readonly id:string;readonly origin:UsageOrigin}
const usageTask=new AsyncLocalStorage<UsageTask>();
/** Only the host starts a task. Inherit it across parallel calls, retries and asynchronous follow-up work. */
export function withUsageTask<T>(origin:UsageOrigin,work:()=>T):T {
  return usageTask.run(Object.freeze({id:randomUUID(),origin}),work);
}
export function currentUsageTask():UsageTask|undefined{return usageTask.getStore();}

export interface TokenUsage {inputTokens:number;outputTokens:number;cacheReadTokens?:number;cacheWriteTokens?:number;reasoningTokens?:number;totalTokens?:number}
export interface MediaUsageCall {task?:UsageTask;id:string;attempted:true;at:number;provider?:string;model?:string;usage?:TokenUsage}
export interface StatsSessionOwner {sessionId:string;botId:string;rootSessionId:string;kind:UsageKind}
export interface NativeUsageFact {task?:UsageTask;sessionId:string;seq:number;time:number;type:string;turn?:number;step?:number;provider?:string;model?:string;usage?:TokenUsage;compactionId?:string}
export interface AuxiliaryUsageCall {task?:UsageTask;id:string;at:number;provider:string;model:string;usage?:unknown;kind:'compaction'|'progress'|'session-title'}
export type UsageEvent=
  | {type:'session.owner';sessionId:string;botId:string;rootSessionId:string;kind:UsageKind}
  | {type:'usage.context';sessionId:string;seq:number;at:number;provider?:string;model?:string}
  | {type:'usage.attempt';sessionId:string;seq:number;at:number;turn:number;step:number;provider?:string;model?:string;usage?:TokenUsage}
  | {type:'usage.retry';sessionId:string;seq:number;at:number;turn:number;step:number}
  | {type:'usage.compaction';sessionId:string;seq:number;at:number;callId?:string;provider?:string;model?:string;usage?:TokenUsage}
  | {type:'usage.auxiliary';sessionId:string;callId:string;at:number;provider:string;model:string;usage?:TokenUsage}
  | {type:'usage.media';jobId:string;callId:string;botId:string;at:number;provider:string;model:string;usage?:TokenUsage};
const count=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
/** Native Harness counts are disjoint. Reasoning is contained in output. */
export function normalizeNativeUsage(value:unknown):TokenUsage|undefined{
  if(!value||typeof value!=='object')return;const u=value as Record<string,unknown>;
  if(!count(u.inputTokens)||!count(u.outputTokens))return;
  const result:TokenUsage={inputTokens:u.inputTokens,outputTokens:u.outputTokens};
  for(const name of ['cacheReadTokens','cacheWriteTokens','reasoningTokens','totalTokens'] as const){if(u[name]!==undefined){if(!count(u[name]))return;result[name]=u[name];}}
  if((result.reasoningTokens??0)>result.outputTokens)return;
  const known=result.inputTokens+result.outputTokens+(result.cacheReadTokens??0)+(result.cacheWriteTokens??0);
  if(!Number.isSafeInteger(known)||(result.totalTokens!==undefined&&result.totalTokens<known))return;
  return result;
}
/**
 * Native adapters such as pi-ai omit zero counters. The native total and
 * disjoint inputs can prove a missing cache count is zero. Media providers
 * report inclusive prompt counts, which cannot establish this by subtraction.
 * Keep the raw journal unchanged for replay.
 */
export function meteredUsage(kind:UsageKind,usage:TokenUsage|undefined):TokenUsage|undefined {
  if(!usage||kind==='media'||usage.totalTokens===undefined)return usage;
  const {inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,totalTokens}=usage;
  if(cacheReadTokens!==undefined&&cacheWriteTokens!==undefined)return usage;
  if(inputTokens+outputTokens+(cacheReadTokens??0)+(cacheWriteTokens??0)!==totalTokens)return usage;
  return {...usage,cacheReadTokens:cacheReadTokens??0,cacheWriteTokens:cacheWriteTokens??0};
}

/** OpenAI-compatible media counters include cache hits in aggregate prompt input. */
export function normalizeProviderUsage(value:unknown):TokenUsage|undefined{
  if(!value||typeof value!=='object')return;const u=value as Record<string,any>;
  const input=u.prompt_tokens??u.input_tokens,output=u.completion_tokens??u.output_tokens;
  if(!count(input)||!count(output))return;
  const read=u.prompt_cache_hit_tokens??u.prompt_tokens_details?.cached_tokens??u.input_tokens_details?.cached_tokens;
  const write=u.cache_creation_input_tokens??u.prompt_tokens_details?.cache_write_tokens;
  const reasoning=u.completion_tokens_details?.reasoning_tokens??u.output_tokens_details?.reasoning_tokens;
  if((read!==undefined&&!count(read))||(write!==undefined&&!count(write)))return;
  const uncached=input-(read??0)-(write??0);if(!count(uncached))return;
  return normalizeNativeUsage({inputTokens:uncached,outputTokens:output,...read===undefined?{}:{cacheReadTokens:read},...write===undefined?{}:{cacheWriteTokens:write},...reasoning===undefined?{}:{reasoningTokens:reasoning},totalTokens:u.total_tokens??input+output});
}

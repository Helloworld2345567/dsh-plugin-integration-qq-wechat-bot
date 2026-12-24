import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {BotInstance} from './types.js';
import type {ChannelRegistry} from './channel-registry.js';
import type {StatsDataPort,StatsProjectionCall} from './ports/stats.js';
export {normalizeNativeUsage,normalizeProviderUsage} from './usage.js';
import {readUsagePolicy,estimateCost,type UsagePolicy,type TokenPrice} from './usage-policy.js';
import type {UsageTotals,TaskUsage} from './usage-totals.js';
export type {UsageTotals,TaskUsage} from './usage-totals.js';
import {meteredUsage,currentUsageTask,usageKinds,normalizeNativeUsage,type UsageKind,type NativeUsageFact,type AuxiliaryUsageCall} from './usage.js';
export type {UsageKind,TokenUsage,MediaUsageCall} from './usage.js';
export type AuxiliaryUsage=AuxiliaryUsageCall;

export interface GroupObservation {botId:string;groupId:string;name?:string;event:'observed'|'joined'|'left';at?:number;eventId?:string}
export interface GroupRecord {botId:string;groupId:string;name?:string;state:'observed'|'joined'|'left';firstSeenAt:number;lastSeenAt:number;membershipAt?:number;complete:false}
export const statsQuerySchema=z.object({range:z.enum(['today','7d','30d','all','custom']).default('today'),from:z.union([z.number(),z.string()]).optional(),to:z.union([z.number(),z.string()]).optional(),botId:z.string().max(80).optional(),provider:z.string().max(200).optional(),model:z.string().max(200).optional(),kind:z.enum(usageKinds).optional(),groups:z.boolean().default(true),
  taskOffset:z.number().int().nonnegative().optional(),taskLimit:z.number().int().min(1).max(100).optional(),alertsOnly:z.boolean().optional()}).strict();
export type StatsQueryInput=z.input<typeof statsQuerySchema>;
const toolQuerySchema=statsQuerySchema.omit({taskOffset:true,taskLimit:true,alertsOnly:true}).extend({
  groups:z.boolean().optional(),detail:z.enum(['summary','bots','models','trend','groups','tasks','alerts']).optional(),
  offset:z.number().int().nonnegative().default(0),limit:z.number().int().min(1).max(20).default(5),
});
export interface MessageTotals {received:number;sent:number;failed:number;cancelled:number;unknown:number;pending:number;unknownSentTime:number}
export interface StatsResult {
  timezone:'Asia/Shanghai';range:{preset:string;from:number|null;to:number};
  coverage:{collectionStartedAt:number;earliestMessageAt:number|null;earliestUsageAt:number|null;unknownSentTime:number;legacyUsage:'available_evidence_only';groupListComplete:false};
  summary:UsageTotals&MessageTotals&{totalBots:number;onlineBots:number};
  pricing:Pick<UsagePolicy,'configured'|'issues'|'alerts'>;
  taskCount:number;alertCount:number;unattributedCalls:number;tasks:TaskUsage[];
  bots:Array<UsageTotals&MessageTotals&{id:string;name:string;channel:string;status:string;online:boolean;groupSupport:'observed_only'|'unsupported';groupCount:number}>;
  models:Array<UsageTotals&{botId:string;provider:string;model:string;kind:UsageKind}>;
  trend:Array<UsageTotals&MessageTotals&{date:string}>;groups:GroupRecord[];
}
interface UsageCall extends StatsProjectionCall{}
const DAY=86_400_000,OFFSET=8*3_600_000;
const count=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const text=(value:unknown):string|undefined=>typeof value==='string'&&value.length>0?value.slice(0,200):undefined;
const id=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function shanghaiDay(time:number):string{return new Date(time+OFFSET).toISOString().slice(0,10);}
function timeInput(value:number|string|undefined):number|undefined {const normalized=typeof value==='string'&&/^\d{4}-\d\d-\d\d$/.test(value)?value+'T00:00:00+08:00':typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?$/.test(value)?value+'+08:00':value;if(normalized===undefined)return;const time=typeof normalized==='number'?normalized:Date.parse(normalized);if(!Number.isSafeInteger(time)||time<0)throw Error('INVALID_STATS_TIME');return time;}
export function statsWindow(input:StatsQueryInput,now:number):{preset:string;from:number|null;to:number}{const parsed=statsQuerySchema.parse(input);if(parsed.range==='all')return{preset:'all',from:null,to:now};if(parsed.range==='custom'){const from=timeInput(parsed.from),to=timeInput(parsed.to);if(from===undefined||to===undefined||from>=to)throw Error('INVALID_STATS_RANGE');return{preset:'custom',from,to};}const today=Math.floor((now+OFFSET)/DAY)*DAY-OFFSET;return{preset:parsed.range,from:today-(parsed.range==='7d'?6:parsed.range==='30d'?29:0)*DAY,to:now};}

/** Stable event adapter and projection-backed read model; no SQLite, files or raw history are visible here. */
export class StatsService {
  constructor(readonly data:StatsDataPort,readonly status:()=>ReadonlyMap<string,string>|Record<string,string>=()=>({}),readonly bots:()=>readonly BotInstance[]=()=>[],readonly now:()=>number=Date.now,readonly channels?:ChannelRegistry,readonly policy:UsagePolicy=readUsagePolicy()){this.data.migrateLegacy();}
  migrateLegacy():void{this.data.migrateLegacy();for(const owner of this.data.listSessionOwners())this.refreshSessionProjection(owner.sessionId);}
  observeSession(sessionId:string,botId:string,rootSessionId=sessionId,kind:UsageKind=rootSessionId===sessionId?'agent':'subagent'):void{const previous=this.data.getSessionOwner(sessionId);if(previous&&(previous.botId!==botId||previous.rootSessionId!==rootSessionId))throw Error('STATS_SESSION_OWNER_CONFLICT');const owner={sessionId,botId,rootSessionId,kind};this.data.putSessionOwner(owner);this.data.projection.observeSession(sessionId,botId,rootSessionId,kind);}
  recordNative(sessionId:string,event:{seq:number;time:number;type:string;data:unknown},options?:{refresh?:boolean}):void{if(!count(event.seq)||!count(event.time)||!event.data||typeof event.data!=='object')return;const d=event.data as Record<string,any>,fact:NativeUsageFact={sessionId,seq:event.seq,time:event.time,type:event.type};if(event.type==='request/header'||event.type==='request/context'){const config=event.type==='request/header'?d.header?.config:d;fact.provider=text(config?.provider);fact.model=text(config?.model);}else if(event.type==='assistant/message'||event.type==='assistant/attempt'){if(!count(d.turn)||!count(d.step))return;fact.turn=d.turn;fact.step=d.step;if(options?.refresh!==false)fact.task=currentUsageTask();const chunks=Array.isArray(d.stream)?d.stream:[],last=chunks.findLast((item:any)=>item?.type==='chunk'&&item.chunk?.type==='usage');fact.usage=normalizeNativeUsage(d.usage??last?.chunk.usage);fact.provider=text(d.message?.source?.provider);fact.model=text(d.message?.source?.model);}else if(event.type==='llm/retry-started'){if(!count(d.turn)||!count(d.step))return;fact.turn=d.turn;fact.step=d.step;}else if(event.type==='compaction/summary'){if(d.llmStreamCall!==true)return;fact.provider=text(d.provider);fact.model=text(d.model);fact.usage=normalizeNativeUsage(d.usage);fact.compactionId=text(d.compactionId);if(options?.refresh!==false)fact.task=currentUsageTask();}else return;const factId=id([sessionId,event.seq]),inserted=this.data.putNativeFact(factId,fact);if(options?.refresh!==false&&(inserted||!this.data.projection.hasUsageCall(`session:${sessionId}:${factId}`)))this.refreshSessionProjection(sessionId);}
  recordAuxiliary(sessionId:string,call:AuxiliaryUsage):void{if(!call.id||!count(call.at))return;const key=id([sessionId,call.id]),old=this.data.getAuxiliaryUsage(key),value={sessionId,...call,task:old?.task??call.task??currentUsageTask(),provider:text(call.provider)??'unknown',model:text(call.model)??'unknown',usage:normalizeNativeUsage(call.usage)??old?.usage},changed=this.data.putAuxiliaryUsage(key,value);if(changed||!this.data.projection.hasUsageCall(`session:${sessionId}:${key}`))this.refreshSessionProjection(sessionId);}
  refreshSessions(sessionIds:Iterable<string>):void{for(const sessionId of new Set(sessionIds))this.refreshSessionProjection(sessionId);}
  observeGroup(input:GroupObservation):void{this.data.observeGroup(input,this.now());}
  private refreshSessionProjection(sessionId:string):void{const owner=this.data.getSessionOwner(sessionId);if(!owner)return;const auxiliary=this.data.listAuxiliaryUsage(sessionId),auxKeys=new Set(auxiliary.map(call=>id([sessionId,call.id]))),facts=[...this.data.listNativeFacts(sessionId)].sort((a,b)=>a.seq-b.seq),calls:UsageCall[]=[];let provider='unknown',model='unknown',last:{turn:number;step:number;index:number}|undefined;for(const fact of facts){if(fact.type==='request/header'||fact.type==='request/context'){provider=fact.provider??'unknown';model=fact.model??'unknown';continue;}if(fact.type==='llm/retry-started'){if(last?.turn===fact.turn&&last?.step===fact.step)last=undefined;continue;}const call:UsageCall={id:`session:${sessionId}:${id([sessionId,fact.seq])}`,botId:owner.botId,provider:fact.provider??provider,model:fact.model??model,kind:fact.type==='compaction/summary'?'compaction':owner.kind,at:fact.time,usage:fact.usage,task:fact.task};if(fact.type==='compaction/summary'){if(!fact.compactionId||!auxKeys.has(id([sessionId,fact.compactionId])))calls.push(call);continue;}if(last&&last.turn===fact.turn&&last.step===fact.step){const previous=calls[last.index];calls[last.index]={...call,id:previous.id,task:previous.task??call.task,usage:call.usage??previous.usage};}else{calls.push(call);last={turn:fact.turn!,step:fact.step!,index:calls.length-1};}}for(const call of auxiliary)calls.push({id:`session:${sessionId}:${id([sessionId,call.id])}`,botId:owner.botId,provider:call.provider,model:call.model,kind:call.kind,at:call.at,task:call.task,usage:normalizeNativeUsage(call.usage)});this.data.projection.replaceUsageCalls(`session:${sessionId}`,calls);}
  query(input:StatsQueryInput={}):StatsResult{return this.data.projection.query(input,this.status(),this.bots(),id=>this.channels?.require(id).capabilities.groupSupport??'observed_only',this.now(),this.policy);}
  price(provider:string,model:string,at=this.now()):TokenPrice|undefined {return this.policy.price(provider,model,at);}
  /** Main-model attempts only, oldest to newest. Never mix in progress, child, or summary requests. */
  recentUsage(sessionId:string,limit=8){
    if(!Number.isSafeInteger(limit)||limit<=0)return [];
    return this.data.projection.recentUsage(sessionId,Math.min(limit,100)).map(({provider,model,usage:raw,at,kind})=>{
      const price=this.price(provider,model,at),usage=meteredUsage(kind,raw);
      return {provider,model,usage,at,currency:price?.currency,outputRate:price?.output,cost:estimateCost(usage,price)};
    });
  }
  /** Bounded, paged model view. The management panel continues to use the full read model. */
  toolQuery(input:unknown={}){
    const {detail,groups,offset,limit,...filters}=toolQuerySchema.parse(input);
    const section=detail??(groups?'groups':'summary');
    const result=this.query({...filters,groups:section==='groups',alertsOnly:section==='alerts',taskOffset:offset,taskLimit:limit});
    const {summary:s,range,taskCount,alertCount,unattributedCalls}=result;
    const usage=(row:UsageTotals)=>({
      calls:row.calls,knownTokens:row.knownTokens,unknownUsageCalls:row.unknownUsageCalls,
      inputTokens:row.inputTokens,outputTokens:row.outputTokens,cacheReadTokens:row.cacheReadTokens,cacheWriteTokens:row.cacheWriteTokens,
      unknownCacheReadCalls:row.unknownCacheReadCalls,unknownCacheWriteCalls:row.unknownCacheWriteCalls,
      cacheHitRate:row.cacheHitRate,cacheMeasuredCalls:row.cacheMeasuredCalls,estimatedCost:row.estimatedCost,unknownCostCalls:row.unknownCostCalls,
    });
    if(section==='summary')return {range,summary:{...usage(s),received:s.received,sent:s.sent,failed:s.failed,unknown:s.unknown,cancelled:s.cancelled,pending:s.pending,
      onlineBots:s.onlineBots,totalBots:s.totalBots,taskCount,alertCount,unattributedCalls}};
    const rows:unknown[]=[];
    let total=0;
    const page=<T>(source:T[],render:(value:T)=>unknown)=>{
      total=source.length;
      rows.push(...source.slice(offset,offset+limit).map(render));
    };
    switch(section){
      case 'models':page(result.models,row=>({botId:row.botId,provider:row.provider,model:row.model,kind:row.kind,...usage(row),
        reasoningTokens:row.reasoningTokens,unknownReasoningCalls:row.unknownReasoningCalls}));break;
      case 'bots':page(result.bots,row=>({botId:row.id,name:row.name,status:row.status,received:row.received,sent:row.sent,groupCount:row.groupCount,...usage(row)}));break;
      case 'trend':page(result.trend,row=>({date:row.date,received:row.received,sent:row.sent,...usage(row)}));break;
      case 'groups':page(result.groups,row=>row);break;
      case 'tasks':case 'alerts':
        total=section==='tasks'?taskCount:alertCount;
        rows.push(...result.tasks.map(row=>({id:row.id,botId:row.botId,origin:row.origin,firstAt:row.firstAt,alerts:row.alerts,...usage(row)})));
    }
    while(rows.length>1&&JSON.stringify(rows).length>4096)rows.pop();
    const next=offset+rows.length;
    return {range,detail:section,rows,total,nextOffset:next<total?next:null};
  }
}

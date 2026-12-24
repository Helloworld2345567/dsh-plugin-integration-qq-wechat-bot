import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {BotInstance,Delivery,InboundMessage} from '../../core/types.js';
import type {GroupObservation,GroupRecord,MessageTotals,StatsQueryInput,StatsResult,TaskUsage} from '../../core/stats.js';
import {shanghaiDay,statsQuerySchema,statsWindow} from '../../core/stats.js';
import type {StatsProjectionCall,StatsProjectionRepository} from '../../core/ports/stats.js';
import {addUsage,taskAlerts,usageZero,type UsageTotals} from '../../core/usage-totals.js';
import {estimateCost,type UsagePolicy} from '../../core/usage-policy.js';
import {meteredUsage,type MediaUsageCall,type UsageKind} from '../../core/usage.js';

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const count=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const messageZero=():MessageTotals=>({received:0,sent:0,failed:0,cancelled:0,unknown:0,pending:0,unknownSentTime:0});
interface MessageRow {id:string;botId:string;kind:'received'|'delivery';state?:Delivery['state'];at?:number;unknownSentTime?:boolean}
export class SqliteStatsProjection implements StatsProjectionRepository {
  constructor(readonly db:DatabaseSync,readonly now:()=>number=Date.now){this.db.exec(`CREATE TABLE IF NOT EXISTS stats_usage_calls(id TEXT PRIMARY KEY,json TEXT NOT NULL,at INTEGER NOT NULL,bot TEXT NOT NULL);CREATE INDEX IF NOT EXISTS stats_usage_at ON stats_usage_calls(at,bot);CREATE TABLE IF NOT EXISTS stats_message_facts(id TEXT PRIMARY KEY,json TEXT NOT NULL,at INTEGER,bot TEXT NOT NULL);CREATE INDEX IF NOT EXISTS stats_message_at ON stats_message_facts(at,bot);CREATE TABLE IF NOT EXISTS stats_group_projection(id TEXT PRIMARY KEY,json TEXT NOT NULL);CREATE TABLE IF NOT EXISTS stats_projection_meta(id TEXT PRIMARY KEY,json TEXT NOT NULL);`);if(!this.meta('coverage'))this.putMeta('coverage',{collectionStartedAt:now()});}
  private meta<T>(id:string):T|undefined{const row=this.db.prepare('SELECT json FROM stats_projection_meta WHERE id=?').get(id) as {json:string}|undefined;return row?JSON.parse(row.json):undefined;}
  private putMeta(id:string,value:unknown):void{this.db.prepare('INSERT INTO stats_projection_meta VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(id,JSON.stringify(value));}
  collectionStartedAt():number{return this.meta<{collectionStartedAt:number}>('coverage')!.collectionStartedAt;}
  initializeCoverage(at:number):void{const current=this.collectionStartedAt();if(at<current)this.putMeta('coverage',{collectionStartedAt:at});}
  observeSession(sessionId:string,botId:string,rootSessionId:string,kind:UsageKind):void{const id=`owner:${sessionId}`,previous=this.meta<any>(id);if(previous&&(previous.botId!==botId||previous.rootSessionId!==rootSessionId))throw Error('STATS_SESSION_OWNER_CONFLICT');this.putMeta(id,{sessionId,botId,rootSessionId,kind});}
  sessionOwner(sessionId:string){return this.meta<{sessionId:string;botId:string;rootSessionId:string;kind:UsageKind}>(`owner:${sessionId}`);}
  // The index range narrows the scan. The final length check separates session IDs containing ':'.
  private ownerBounds(ownerKey:string):[string,string,number] {
    return [ownerKey+':',ownerKey+';',[...ownerKey].length+1+64];
  }
  replaceUsageCalls(ownerKey:string,calls:readonly StatsProjectionCall[]):void {
    const rows=this.db.prepare('SELECT id,json FROM stats_usage_calls WHERE id>=? AND id<? AND length(id)=?')
      .all(...this.ownerBounds(ownerKey)) as {id:string;json:string}[];
    const previous=new Map(rows.map(row=>[row.id,row.json]));
    for(const call of calls){
      if(previous.get(call.id)!==JSON.stringify(call))this.upsertUsageCall(call);
      previous.delete(call.id);
    }
    for(const id of previous.keys())this.db.prepare('DELETE FROM stats_usage_calls WHERE id=?').run(id);
  }
  recentUsage(sessionId:string,limit:number):StatsProjectionCall[]{
    const rows=this.db.prepare(`SELECT json FROM stats_usage_calls WHERE id>=? AND id<? AND length(id)=? AND json_extract(json,'$.kind')='agent'
      ORDER BY at DESC,rowid DESC LIMIT ?`).all(...this.ownerBounds(`session:${sessionId}`),limit) as {json:string}[];
    return rows.reverse().map(row=>JSON.parse(row.json) as StatsProjectionCall);
  }
  hasUsageCall(id:string):boolean{return Boolean(this.db.prepare('SELECT 1 FROM stats_usage_calls WHERE id=? LIMIT 1').get(id));}
  upsertUsageCall(call:StatsProjectionCall):void{this.db.prepare('INSERT INTO stats_usage_calls VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json,at=excluded.at,bot=excluded.bot').run(call.id,JSON.stringify(call),call.at,call.botId);}
  upsertMediaCalls(jobId:string,botId:string,calls:readonly MediaUsageCall[]):void{const rows=calls.filter(call=>call.attempted).map(call=>({id:`job:${jobId}:${hash([jobId,call.id])}`,botId,provider:call.provider??'unknown',model:call.model??'unknown',kind:'media' as const,at:call.at,usage:call.usage,task:call.task}));this.replaceUsageCalls(`job:${jobId}`,rows);}
  observeReceived(message:InboundMessage):void{const row:MessageRow={id:hash(['received',message.scope.botId,message.scope.platform,message.scope.accountId,message.scope.channelId,message.scope.senderId,message.id]),botId:message.scope.botId,kind:'received',at:message.timestamp};this.db.prepare('INSERT OR IGNORE INTO stats_message_facts VALUES(?,?,?,?)').run(row.id,JSON.stringify(row),row.at??null,row.botId);}
  observeDelivery(delivery:Delivery):void{const at=delivery.state==='sent'?delivery.sentAt:delivery.state==='unknown'?undefined:delivery.updatedAt??delivery.createdAt;const row:MessageRow={id:`delivery:${delivery.id}`,botId:delivery.botId,kind:'delivery',state:delivery.state,at,unknownSentTime:delivery.state==='sent'&&!count(at)};this.db.prepare('INSERT INTO stats_message_facts VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json,at=excluded.at,bot=excluded.bot').run(row.id,JSON.stringify(row),row.at??null,row.botId);}
  importGroup(record:GroupRecord):void{const key=hash([record.botId,record.groupId]);this.db.prepare('INSERT INTO stats_group_projection VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(key,JSON.stringify(record));}
  observeGroup(input:GroupObservation):void{if(!input.botId||!input.groupId)return;const at=count(input.at)?input.at:this.now(),key=hash([input.botId,input.groupId]);if(input.eventId){const event=hash([input.botId,input.groupId,input.eventId,input.event]);if(this.meta(event))return;this.putMeta(event,{at});}const row=this.db.prepare('SELECT json FROM stats_group_projection WHERE id=?').get(key) as {json:string}|undefined;const old=row?JSON.parse(row.json) as GroupRecord:undefined;const membership=input.event!=='observed'&&at>=(old?.membershipAt??0);const value:GroupRecord={...old,botId:input.botId,groupId:input.groupId,name:typeof input.name==='string'?input.name.slice(0,200):old?.name,state:membership?input.event:old?.state??'observed',firstSeenAt:Math.min(old?.firstSeenAt??at,at),lastSeenAt:Math.max(old?.lastSeenAt??at,at),membershipAt:membership?at:old?.membershipAt,complete:false};this.db.prepare('INSERT INTO stats_group_projection VALUES(?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(key,JSON.stringify(value));}
  query(input:StatsQueryInput,status:ReadonlyMap<string,string>|Record<string,string>,availableBots:readonly BotInstance[],channelGroupSupport:(id:string)=>'unsupported'|'observed_only',now:number,policy:UsagePolicy):StatsResult{const q=statsQuerySchema.parse(input),range=statsWindow(q,now),inRange=(at:number)=>at>=(range.from??0)&&(q.range==='custom'?at<range.to:at<=range.to),getStatus=(id:string)=>'get'in status&&typeof status.get==='function'?status.get(id):(status as Record<string,string>)[id];const groups=(this.db.prepare('SELECT json FROM stats_group_projection').all() as {json:string}[]).map(row=>JSON.parse(row.json) as GroupRecord).filter(group=>!q.botId||group.botId===q.botId);const selectedBots=availableBots.filter(bot=>!q.botId||bot.id===q.botId),bots=selectedBots.map(bot=>({id:bot.id,name:bot.name,channel:bot.channel,status:getStatus(bot.id)??'stopped',online:getStatus(bot.id)==='connected',groupSupport:channelGroupSupport(bot.channel),groupCount:groups.filter(group=>group.botId===bot.id&&group.state!=='left').length,...usageZero(),...messageZero()}));const botMap=new Map(bots.map(bot=>[bot.id,bot])),summary={...usageZero(),...messageZero(),totalBots:selectedBots.filter(bot=>!bot.archived).length,onlineBots:bots.filter(bot=>bot.online).length},models=new Map<string,StatsResult['models'][number]>(),trendMap=new Map<string,StatsResult['trend'][number]>(),trend=(at:number)=>{const day=shanghaiDay(at);let row=trendMap.get(day);if(!row){row={date:day,...usageZero(),...messageZero()};trendMap.set(day,row);}return row;};const tasks=new Map<string,TaskUsage>();
    let unattributedCalls=0;
    const calls=this.db.prepare('SELECT json FROM stats_usage_calls WHERE at>=? AND at<=?').iterate(range.from??0,range.to);
    for(const row of calls){
      const call=JSON.parse(row.json as string) as StatsProjectionCall;
      if(!inRange(call.at)||!botMap.has(call.botId)||(q.model&&call.model!==q.model)||(q.provider&&call.provider!==q.provider)||(q.kind&&call.kind!==q.kind))continue;const key=hash([call.botId,call.provider,call.model,call.kind]);let model=models.get(key);if(!model){model={botId:call.botId,provider:call.provider,model:call.model,kind:call.kind,...usageZero()};models.set(key,model);}
      const targets:UsageTotals[]=[summary,botMap.get(call.botId)!,model,trend(call.at)];
      if(call.task){
        const key=JSON.stringify([call.botId,call.task.id]);
        let task=tasks.get(key);
        if(!task){
          task={...usageZero(),...call.task,botId:call.botId,firstAt:call.at,lastAt:call.at,alerts:[]};
          tasks.set(key,task);
        }
        task.firstAt=Math.min(task.firstAt,call.at);
        task.lastAt=Math.max(task.lastAt,call.at);
        targets.push(task);
      }else unattributedCalls++;
      const usage=meteredUsage(call.kind,call.usage);
      const price=policy.price(call.provider,call.model,call.at),cost=estimateCost(usage,price);
      for(const target of targets)addUsage(target,usage,price?.currency,cost);
    }
    const allTasks=[...tasks.values()].sort((a,b)=>b.lastAt-a.lastAt||a.id.localeCompare(b.id));
    const alerts=allTasks.filter(task=>{
      task.alerts=taskAlerts(task,policy.alerts);
      return task.alerts.length>0;
    });
    const offset=q.taskOffset??0,page=(q.alertsOnly?alerts:allTasks).slice(offset,offset+(q.taskLimit??20));
    let unknownSentTime=0;
    const facts=this.db.prepare('SELECT json FROM stats_message_facts WHERE (at>=? AND at<=?) OR at IS NULL').iterate(range.from??0,range.to);
    for(const row of facts){
      const fact=JSON.parse(row.json as string) as MessageRow;
      const bot=botMap.get(fact.botId);if(!bot)continue;if(fact.unknownSentTime){unknownSentTime++;bot.unknownSentTime++;summary.unknownSentTime++;}if(!count(fact.at)?q.range!=='all':!inRange(fact.at))continue;if(fact.kind==='received'){summary.received++;bot.received++;if(count(fact.at))trend(fact.at).received++;continue;}const key=fact.state==='pending'||fact.state==='sending'?'pending':fact.state!;summary[key]++;bot[key]++;if(count(fact.at))trend(fact.at)[key]++;}const usageAll=this.db.prepare('SELECT MIN(at) earliest FROM stats_usage_calls').get() as {earliest:number|null},messageAll=this.db.prepare("SELECT MIN(at) earliest FROM stats_message_facts WHERE json LIKE '%\"kind\":\"received\"%'").get() as {earliest:number|null};return{timezone:'Asia/Shanghai',range,taskCount:tasks.size,alertCount:alerts.length,unattributedCalls,tasks:page,
      pricing:{configured:policy.configured,issues:policy.issues,alerts:policy.alerts},
      coverage:{collectionStartedAt:this.collectionStartedAt(),earliestMessageAt:messageAll.earliest,earliestUsageAt:usageAll.earliest,unknownSentTime,legacyUsage:'available_evidence_only',groupListComplete:false},summary,bots,models:[...models.values()].sort((a,b)=>b.knownTokens-a.knownTokens),trend:[...trendMap.values()].sort((a,b)=>a.date.localeCompare(b.date)),groups:q.groups?groups:[]};}
}

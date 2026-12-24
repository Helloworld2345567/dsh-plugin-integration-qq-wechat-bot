import {test} from 'node:test';
import {NativeHarness} from '../../../src/harness/bridge.js';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {SqlitePersistence} from '../../../src/infrastructure/sqlite/persistence.js';
import {scopeKey} from '../../../src/core/identity.js';
import {Assets,MediaService} from '../../../src/core/media.js';
import {currentUsageTask,meteredUsage,withUsageTask} from '../../../src/core/usage.js';
import {estimateCost,readUsagePolicy} from '../../../src/core/usage-policy.js';
import {renderStats} from '../../../src/core/features.js';
import {StatsService,normalizeProviderUsage,statsWindow,shanghaiDay} from '../../../src/core/stats.js';
import {botSchema,type CallerScope,type ChannelAdapter} from '../../../src/core/types.js';
import {createChannelRegistry} from '../../../src/core/channel-registry.js';
import {seedLegacyDeliveryState,seedMalformedStatsBinding,seedMediaJob} from '../../fixtures/sqlite-fixtures.js';


const now=Date.parse('2026-10-22T12:00:00+08:00');
const adapter={} as ChannelAdapter;const channels=createChannelRegistry([{id:'qq',displayName:'QQ',adapter,capabilities:{conversations:['private','group'],login:[],groupSupport:'observed_only'}},{id:'weixin',displayName:'微信',adapter,capabilities:{conversations:['private'],login:[],groupSupport:'unsupported'}}]);
async function fixture(t:any){const dir=await mkdtemp(path.resolve('.codex/stats-test-'));const store=new SqlitePersistence(dir);t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});for(const channel of ['qq','weixin'] as const)store.bots.saveBot(botSchema.parse({id:channel,name:channel,channel,accountId:channel}));const stats=new StatsService(store.statsData,()=>new Map([['qq','connected'],['weixin','connecting']]),()=>store.bots.bots(),()=>now,channels);return{store,stats};}
const usage=(inputTokens:number,outputTokens=5)=>({inputTokens,outputTokens,cacheReadTokens:3,cacheWriteTokens:2,reasoningTokens:2});
test('native replay deduplicates and a retry opens a new metered attempt',async t=>{
  const {stats}=await fixture(t);stats.observeSession('session','qq');
  const events=[
    {seq:0,type:'request/header',data:{header:{config:{provider:'provider',model:'requested'}}}},
    {seq:1,type:'assistant/attempt',data:{turn:0,step:0,stream:[{type:'chunk',chunk:{type:'usage',usage:usage(10)}}]}},
    {seq:2,type:'assistant/message',data:{turn:0,step:0,message:{source:{provider:'actual',model:'actual-model'}},usage:usage(20)}},
    {seq:3,type:'llm/retry-started',data:{turn:0,step:0}},
    {seq:4,type:'assistant/message',data:{turn:0,step:0,message:{source:{provider:'actual',model:'actual-model'}},usage:usage(30)}},
    {seq:5,type:'assistant/attempt',data:{turn:0,step:1,stream:[]}},
  ].map(e=>({...e,time:now-100}));
  for(const e of events)stats.recordNative('session',e);for(const e of events.toReversed())stats.recordNative('session',e);
  stats.migrateLegacy();const result=stats.query();assert.equal(result.summary.calls,3);assert.equal(result.summary.unknownUsageCalls,1);assert.equal(result.summary.inputTokens,50);assert.equal(result.summary.outputTokens,10);assert.equal(result.summary.reasoningTokens,4);assert.equal(result.summary.knownTokens,70);
  assert.equal(result.models.find(m=>m.model==='actual-model')?.calls,2);assert.equal(result.models.find(m=>m.model==='requested')?.unknownUsageCalls,1);
});
test('duplicate native events add one fact and rebuild only once while recovering a missing projection',async t=>{
  const {stats}=await fixture(t);stats.observeSession('counted','qq');let rebuilds=0;const replace=stats.data.projection.replaceUsageCalls.bind(stats.data.projection);stats.data.projection.replaceUsageCalls=(owner,calls)=>{rebuilds++;replace(owner,calls);};
  const event={seq:1,time:now,type:'assistant/message',data:{turn:0,step:0,message:{source:{provider:'p',model:'m'}},usage:usage(2)}};
  for(let i=0;i<10;i++)stats.recordNative('counted',event);assert.equal(rebuilds,1);
  stats.data.projection.replaceUsageCalls('session:counted',[]);stats.recordNative('counted',event);assert.equal(rebuilds,3);
});
test('child, compaction and media attribution retain unknown usage without counting local work',async t=>{
  const {stats,store}=await fixture(t);stats.observeSession('child','qq','parent');
  stats.recordNative('child',{seq:1,time:now-10,type:'assistant/message',data:{turn:0,step:0,message:{source:{provider:'p',model:'child'}},usage:usage(1)}});
  stats.recordNative('child',{seq:2,time:now-10,type:'compaction/summary',data:{compactionId:'c',provider:'p',model:'summary',llmStreamCall:true,usage:usage(2)}});
  stats.recordNative('child',{seq:3,time:now-10,type:'compaction/summary',data:{compactionId:'template',provider:'p',model:'template'}});
  seedMediaJob(store,'local',{id:'local',botId:'qq',operation:'document_read'});
  seedMediaJob(store,'image',{id:'image',botId:'qq',modelCalls:[{id:'one',attempted:true,at:now-10,provider:'image',model:'image'},{id:'one',attempted:true,at:now-10,provider:'image',model:'image'}]});
  stats.migrateLegacy();const result=stats.query();assert.equal(result.summary.calls,3);assert.deepEqual(result.models.map(m=>m.kind).sort(),['compaction','media','subagent']);assert.equal(stats.query({kind:'media'}).summary.unknownUsageCalls,1);
  assert.throws(()=>stats.observeSession('child','weixin','parent'),/OWNER_CONFLICT/);
});
test('media attribution skips malformed legacy bindings without crashing or guessing a bot owner',async t=>{
  const {stats,store}=await fixture(t);const valid=store.sessions.binding({botId:'qq',platform:'qq',accountId:'qq',kind:'private',channelId:'alice',senderId:'alice'});
  for(const [key,value] of [['partial',{sessionId:'old'}],['missing',null],['guessed',{key:'guessed',scope:{botId:'qq'}}],['bad-hash',{...valid,key:'bad-hash'}]] as const)seedMalformedStatsBinding(store,key,value);
  for(const scope of [valid.key,'partial','missing','guessed','bad-hash'])seedMediaJob(store,scope,{id:scope,scope,modelCalls:[{id:'one',attempted:true,at:now-10,provider:'media',model:'actual',usage:usage(7)}]});
  stats.migrateLegacy();const result=stats.query();assert.equal(result.summary.calls,1);assert.equal(result.models[0].botId,'qq');assert.equal(result.summary.inputTokens,7);
});
test('compaction seam records failed requests and merges successful native summary once',async t=>{
  const {stats}=await fixture(t);stats.observeSession('s','qq');
  stats.recordAuxiliary('s',{id:'failed',at:now-10,provider:'p',model:'summary',kind:'compaction'});
  stats.recordAuxiliary('s',{id:'success',at:now-5,provider:'p',model:'summary',usage:usage(40),kind:'compaction'});
  stats.recordNative('s',{seq:1,time:now-5,type:'compaction/summary',data:{compactionId:'success',provider:'p',model:'summary',llmStreamCall:true,usage:usage(40)}});
  stats.migrateLegacy();const result=stats.query();assert.equal(result.summary.calls,2);assert.equal(result.summary.unknownUsageCalls,1);assert.equal(result.summary.inputTokens,40);
});
test('a media dispatch journal recovers usage after worker or host interruption',async t=>{
  const {stats,store}=await fixture(t);const folder=path.join(store.home,'jobs','interrupted');await mkdir(folder,{recursive:true});
  const task=withUsageTask('chat',()=>currentUsageTask()!);
  seedMediaJob(store,'interrupted',{id:'interrupted',task,botId:'qq',provider:'native-provider',requestedModel:'configured',state:'running'});
  await writeFile(path.join(folder,'model-usage.json'),JSON.stringify([{id:'call',attempted:true,at:now-1,model:'actual',usage:{prompt_tokens:30,completion_tokens:8}}]));
  stats.migrateLegacy();const result=stats.query();assert.equal(result.summary.calls,1);assert.equal(result.summary.knownTokens,38);assert.equal(result.models[0].provider,'native-provider');assert.equal(result.models[0].model,'actual');
  await rm(folder,{recursive:true});
  stats.migrateLegacy();
  assert.equal(stats.query().tasks[0].id,task.id);
  assert.equal(stats.query().summary.knownTokens,38);
});
test('media raw counters normalize caches once and reasoning remains part of output',()=>{
  assert.deepEqual(normalizeProviderUsage({prompt_tokens:100,completion_tokens:20,prompt_tokens_details:{cached_tokens:40},completion_tokens_details:{reasoning_tokens:5}}),{inputTokens:60,outputTokens:20,cacheReadTokens:40,reasoningTokens:5,totalTokens:120});
  assert.equal(normalizeProviderUsage({prompt_tokens:10}),undefined);assert.equal(normalizeProviderUsage({prompt_tokens:10,completion_tokens:1,prompt_cache_hit_tokens:30}),undefined);
});
test('China day boundaries and date custom input do not inherit host timezone',()=>{
  const boundary=Date.parse('2026-10-21T16:00:00Z');assert.equal(shanghaiDay(boundary-1),'2026-10-21');assert.equal(shanghaiDay(boundary),'2026-10-22');
  assert.equal(statsWindow({range:'today'},now).from,boundary);assert.equal(statsWindow({range:'7d'},now).from,boundary-6*86400000);
  assert.deepEqual(statsWindow({range:'custom',from:'2026-10-21',to:'2026-10-22'},now),{preset:'custom',from:boundary-86400000,to:boundary});assert.throws(()=>statsWindow({range:'custom',from:'bad',to:'2026-10-22'},now));
  assert.equal(statsWindow({range:'custom',from:'2026-10-22T00:00',to:'2026-10-22T01:00'},now).from,boundary);
});
test('custom date end is exclusive for both model usage and received messages at Shanghai midnight',async t=>{
  const {stats,store}=await fixture(t);const boundary=Date.parse('2026-10-22T00:00:00+08:00');const scope:CallerScope={botId:'qq',platform:'qq',accountId:'qq',kind:'private',channelId:'alice',senderId:'alice'};
  stats.observeSession('boundary','qq');
  for(const [index,at] of [boundary-1,boundary,boundary+1].entries()){store.inbox.accept({id:String(index),scope,text:'boundary',attachments:[],reply:{},timestamp:at});stats.recordNative('boundary',{seq:index,time:at,type:'assistant/message',data:{turn:index,step:0,message:{source:{provider:'p',model:'m'}},usage:usage(1)}});}
  const before=stats.query({range:'custom',from:'2026-10-21',to:'2026-10-22'});assert.equal(before.summary.calls,1);assert.equal(before.summary.received,1);assert.deepEqual(before.trend.map(row=>row.date),['2026-10-21']);
  const after=stats.query({range:'custom',from:'2026-10-22',to:'2026-10-23'});assert.equal(after.summary.calls,2);assert.equal(after.summary.received,2);
});
test('durable messages count accepted delivery pieces and expose unknown legacy sending times',async t=>{
  const {stats,store}=await fixture(t);const scope:CallerScope={botId:'qq',platform:'qq',accountId:'qq',kind:'private',channelId:'alice',senderId:'alice'};
  const input={id:'m',scope,text:'hello',attachments:[],reply:{},timestamp:now-100};assert.equal(store.inbox.accept(input),true);assert.equal(store.inbox.accept(input),false);
  const binding=store.sessions.binding(scope);store.deliveries.enqueue(binding,'m','turn',[{type:'text',text:'1'},{type:'text',text:'2'},{type:'text',text:'3'}],{});
  for(const [i,d] of store.deliveries.deliveries().entries())seedLegacyDeliveryState(store,d,i===2?'unknown':'sent',i===0?now-30:undefined);
  stats.migrateLegacy();const today=stats.query();assert.equal(today.summary.received,1);assert.equal(today.summary.sent,1);assert.equal(today.summary.unknownSentTime,1);assert.equal(today.summary.onlineBots,1);
  const all=stats.query({range:'all'});assert.equal(all.summary.sent,2);assert.equal(all.summary.unknown,1);assert.equal(all.bots.find(b=>b.id==='weixin')?.groupSupport,'unsupported');
});
test('group observation cannot turn a departed group into confirmed joined membership',async t=>{
  const {stats}=await fixture(t);stats.observeGroup({botId:'qq',groupId:'group',event:'joined',at:now-20,eventId:'joined'});stats.observeGroup({botId:'qq',groupId:'group',event:'left',at:now-10,eventId:'left'});stats.observeGroup({botId:'qq',groupId:'group',event:'observed',at:now,name:'Example'});stats.observeGroup({botId:'qq',groupId:'group',event:'joined',at:now-20,eventId:'joined'});
  stats.migrateLegacy();const result=stats.query();assert.equal(result.groups[0].state,'left');assert.equal(result.groups[0].lastSeenAt,now);assert.equal(result.bots.find(b=>b.id==='qq')?.groupCount,0);assert.equal(result.coverage.groupListComplete,false);
});
test('source retention preserves projected message and usage statistics',async t=>{
  const {stats,store}=await fixture(t);const scope:CallerScope={botId:'qq',platform:'qq',accountId:'qq',kind:'private',channelId:'retained',senderId:'retained'};const at=now-40*86400000;store.inbox.accept({id:'old',scope,text:'old',attachments:[],reply:{},timestamp:at});store.inbox.mark(scopeKey(scope),['old'],'complete');stats.observeSession('retained-session','qq');stats.recordNative('retained-session',{seq:1,time:at,type:'assistant/message',data:{turn:0,step:0,message:{source:{provider:'p',model:'m'}},usage:usage(9)}});const before=stats.query({range:'all'});store.retain(now,{inbox:30,delivery:30,metric:30,failure:30});const after=stats.query({range:'all'});assert.deepEqual(after,before);
});
test('legacy group messages backfill only observed membership evidence',async t=>{
  const dir=await mkdtemp(path.resolve('.codex/stats-backfill-'));const store=new SqlitePersistence(dir);t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});
  store.bots.saveBot(botSchema.parse({id:'qq',name:'QQ',channel:'qq',accountId:'qq'}));
  store.inbox.accept({id:'old',scope:{botId:'qq',platform:'qq',accountId:'qq',kind:'group',channelId:'old-room',senderId:'member'},text:'old',attachments:[],reply:{},timestamp:now-86400000});
  const stats=new StatsService(store.statsData,undefined,()=>store.bots.bots(),()=>now,channels);const result=stats.query({range:'all'});
  assert.equal(result.groups[0].groupId,'old-room');assert.equal(result.groups[0].state,'observed');assert.equal(result.groups[0].complete,false);
});


test('progress calls are separately metered including failed and unknown usage',async t=>{
  const {stats}=await fixture(t);stats.observeSession('progress-session','qq');
  const call={id:'progress-one',at:now-1,provider:'p',model:'m',kind:'progress' as const};
  stats.recordAuxiliary('progress-session',call);stats.recordAuxiliary('progress-session',{...call,usage:usage(3)});
  stats.recordAuxiliary('progress-session',{...call,id:'failed-progress'});
  const result=stats.query({kind:'progress'});assert.equal(result.summary.calls,2);assert.equal(result.summary.unknownUsageCalls,1);assert.equal(result.summary.inputTokens,3);assert.equal(result.models[0].kind,'progress');assert.equal(stats.query({kind:'agent'}).summary.calls,0);
});

test('weighted hit rate excludes unknown samples and cost retains currencies and unknown calls',async t=>{
  const {store}=await fixture(t);
  const base={provider:'p',currency:'CNY',input:2,read:0.1,write:3,output:8};
  const policy=readUsagePolicy({BOT_TOKEN_RATES_JSON:JSON.stringify([{...base,model:'chat'},{...base,model:'other',currency:'USD'}])});
  const stats=new StatsService(store.statsData,undefined,()=>store.bots.bots(),()=>now,channels,policy);
  stats.observeSession('main','qq');
  const samples=[
    {inputTokens:20,cacheReadTokens:70,cacheWriteTokens:10,outputTokens:30,reasoningTokens:11},
    {inputTokens:100,cacheReadTokens:800,totalTokens:920,outputTokens:20},
    {inputTokens:900,outputTokens:5},
    {inputTokens:10,cacheReadTokens:5,outputTokens:3},
    undefined,
  ];
  for(const [seq,usage] of samples.entries())stats.recordNative('main',{seq,time:now-50+seq,type:'assistant/message',data:{
    turn:seq,step:0,message:{source:{provider:'p',model:seq===1?'other':'chat'}},usage}});
  const totals=stats.query().summary;
  assert.equal(totals.cacheHitRate,870/1000);
  assert.equal(totals.cacheMeasuredCalls,2);
  assert.equal(totals.cacheMeasuredInput,1000);
  assert.equal(totals.unknownUsageCalls,1);
  assert.equal(totals.unknownCostCalls,3);
  assert.deepEqual(totals.estimatedCost,{CNY:(20*2+70*.1+10*3+30*8)/1e6,USD:(100*2+800*.1+20*8)/1e6});
  assert.equal(stats.query({model:'other'}).summary.cacheHitRate,800/900);
  assert.equal(stats.query({model:'missing'}).summary.cacheHitRate,null);
  assert.equal(stats.query({model:'missing'}).summary.unknownCostCalls,0);
  assert.deepEqual(stats.recentUsage('main',2).map(row=>row.at),[now-47,now-46]);
  assert.match(renderStats(stats.query(),'zh'),/87%.*CNY.*USD/);
  assert.match(renderStats(stats.query(),'en'),/87%.*CNY.*USD/);
});

test('native disjoint totals prove zero hits while inclusive media totals and incomplete statistics remain unknown',async t=>{
  const {store}=await fixture(t);
  const policy=readUsagePolicy({BOT_TOKEN_RATES_JSON:JSON.stringify([{provider:'p',model:'m',currency:'CNY',input:2,read:.1,output:5}])});
  const stats=new StatsService(store.statsData,undefined,()=>store.bots.bots(),()=>now,channels,policy);
  stats.observeSession('zero','qq');
  const cold={inputTokens:900,outputTokens:5,totalTokens:905};
  assert.equal(meteredUsage('media',cold)?.cacheReadTokens,undefined);
  assert.equal(meteredUsage('agent',{...cold,totalTokens:906})?.cacheReadTokens,undefined);
  assert.equal(meteredUsage('agent',cold)?.cacheReadTokens,0);
  const samples=[cold,{inputTokens:0,cacheReadTokens:100,outputTokens:5,totalTokens:105}];
  for(const [seq,usage] of samples.entries())stats.recordNative('zero',{seq,time:now-10+seq,type:'assistant/message',
    data:{turn:seq,step:1,message:{source:{provider:'p',model:'m'}},usage}});
  const result=stats.query();
  assert.equal(result.summary.cacheHitRate,.1);
  assert.equal(result.summary.cacheMeasuredCalls,2);
  assert.equal(result.summary.unknownCostCalls,0);
  assert.equal(stats.recentUsage('zero')[0].cost,(900*2+5*5)/1e6);
});

test('time-bound rates apply only to exact routes, including Shanghai holidays and price changes',()=>{
  const rate={provider:'p',currency:'CNY',model:'m',input:1,read:.02,output:4,peakMultiplier:2,holidays:['2026-10-01']};
  const policy=readUsagePolicy({BOT_TOKEN_RATES_JSON:JSON.stringify([
    {...rate,from:'2026-10-01T00:00:00+08:00'},
    {...rate,from:'2026-11-01T00:00:00+08:00',to:'2026-11-02T00:00:00+08:00',input:3},
  ])});
  const input=(local:string)=>policy.price('p','m',Date.parse('2026-'+local+':00+08:00'))?.input;
  assert.equal(input('09-30T11:00'),undefined);
  assert.equal(input('10-01T11:00'),1);
  assert.equal(input('10-22T08:59'),1);
  assert.equal(input('10-22T09:00'),2);
  assert.equal(input('10-22T12:00'),1);
  assert.equal(input('10-22T14:00'),2);
  assert.equal(input('10-22T18:00'),1);
  assert.equal(input('10-24T10:00'),1);
  assert.equal(input('11-01T00:00'),3);
  assert.equal(input('11-02T00:00'),undefined);
  assert.equal(policy.price('other','m',now),undefined);
  assert.equal(policy.price('p','M',now),undefined);
  assert.equal(estimateCost(usage(1),policy.price('p','m',now)),undefined);
  const invalid=readUsagePolicy({BOT_TOKEN_RATES_JSON:JSON.stringify([rate,rate]),BOT_TASK_ALERTS_JSON:'{"calls":-1}'});
  assert.deepEqual(invalid.issues,['rates','alerts']);
  assert.equal(invalid.price('p','m',now),undefined);
  assert.equal(invalid.alerts.calls,12);
  const noRates=readUsagePolicy({});
  assert.equal(noRates.configured,false);
  assert.equal(noRates.price('p','m',now),undefined);
});

test('one host task groups retries, child, media, title and progress across awaits and replay',async t=>{
  const {store}=await fixture(t);
  const policy=readUsagePolicy({BOT_TOKEN_RATES_JSON:JSON.stringify([{provider:'p',model:'m',currency:'CNY',input:1,read:1,write:1,output:1}]),
    BOT_TASK_ALERTS_JSON:JSON.stringify({calls:6,tokens:100,cost:{CNY:.0001}})});
  const stats=new StatsService(store.statsData,undefined,()=>store.bots.bots(),()=>now,channels,policy);
  stats.observeSession('root','qq');
  stats.observeSession('child','qq','root');
  const message=(seq:number)=>({seq,time:now-30+seq,type:'assistant/message',data:{turn:0,step:0,usage:usage(10),message:{source:{provider:'p',model:'m'}}}});
  const title={id:'title',at:now-20,provider:'p',model:'m',kind:'session-title' as const};
  await Promise.all([
    withUsageTask('chat',async()=>{
      stats.recordNative('root',message(1));
      await new Promise<void>(resolve=>setImmediate(resolve));
      stats.recordNative('root',{seq:2,time:now-28,type:'llm/retry-started',data:{turn:0,step:0}});
      stats.recordNative('root',message(3));
      stats.recordNative('child',message(4));
      stats.recordAuxiliary('root',title);
      stats.recordAuxiliary('root',{...title,id:'progress',kind:'progress'});
      seedMediaJob(store,'image-task',{id:'image-task',botId:'qq',modelCalls:[{
        task:currentUsageTask(),attempted:true,id:'one',at:now-10,provider:'p',model:'m',usage:usage(10)}]});
    }),
    withUsageTask('proactive',async()=>{
      await Promise.resolve();
      stats.recordAuxiliary('root',{...title,id:'separate',usage:usage(1)});
    }),
  ]);
  assert.equal(currentUsageTask(),undefined);
  stats.recordAuxiliary('root',{...title,usage:usage(10)});
  stats.recordAuxiliary('root',{...title,id:'legacy'});
  stats.recordNative('root',message(1),{refresh:false});
  stats.migrateLegacy();
  const result=stats.query();
  assert.equal(result.taskCount,2);assert.equal(result.alertCount,1);assert.equal(result.unattributedCalls,1);
  const task=result.tasks.find(item=>item.origin==='chat')!;
  assert.equal(task.calls,6);assert.equal(task.unknownCostCalls,1);assert.equal(task.knownTokens,100);
  assert.deepEqual(task.alerts,['calls','tokens','cost']);
  assert.equal(stats.query({alertsOnly:true}).tasks[0].id,task.id);
  assert.equal(stats.query({kind:'session-title'}).summary.calls,3);
  assert.equal(stats.query({kind:'media'}).tasks[0].id,task.id);
  assert.deepEqual(stats.recentUsage('root').map(row=>row.at),[now-29,now-27]);
  assert.equal(stats.recentUsage('child').length,0);
  assert.equal(stats.recentUsage('root')[0].cost,20/1e6);
  assert.equal(stats.query({kind:'agent'}).alertCount,0);
  assert.equal(stats.toolQuery({detail:'alerts'}).rows?.length,1);
  stats.migrateLegacy();
  assert.deepEqual(stats.query(),result);
});

test('stats tool returns a bounded summary and requests detail pages only on demand',async t=>{
  const {stats}=await fixture(t);
  stats.observeSession('session','qq');
  stats.observeGroup({botId:'qq',groupId:'group',event:'observed',name:'Private group'});
  for(let seq=0;seq<30;seq++)withUsageTask('scheduled',()=>stats.recordNative('session',{
    seq,time:now-100+seq,type:'assistant/message',data:{turn:seq,step:0,message:{source:{provider:'p',model:'model-'+seq}},usage:usage(seq)},
  }));
  const summary=stats.toolQuery();
  assert.equal(summary.summary?.calls,30);assert.ok(!('rows' in summary));
  assert.ok(JSON.stringify(summary).length<800);
  assert.doesNotMatch(JSON.stringify(summary),/Private group|model-1|session/);
  const page=stats.toolQuery({detail:'models',limit:20});
  assert.equal(page.total,30);assert.ok(page.rows!.length<20);assert.equal(page.nextOffset,page.rows!.length);
  assert.ok(JSON.stringify(page.rows).length<=4096);
  const tasks=stats.toolQuery({detail:'tasks',offset:29});
  assert.equal(tasks.rows!.length,1);assert.equal(tasks.nextOffset,null);
  assert.match(JSON.stringify(stats.toolQuery({groups:true})),/Private group/);
  assert.throws(()=>stats.toolQuery({detail:'unknown'}));assert.throws(()=>stats.toolQuery({limit:21}));
  assert.throws(()=>stats.toolQuery({offset:-1}));
});

test('recent usage and projection replacement cannot cross session IDs with a shared prefix',async t=>{
  const {stats}=await fixture(t);
  for(const [sessionId,botId,tokens] of [['s:nested','qq',90],['s','weixin',2]] as const){
    stats.observeSession(sessionId,botId);
    stats.recordNative(sessionId,{seq:0,time:now,type:'assistant/message',data:{turn:0,step:0,usage:usage(tokens)}});
  }
  stats.refreshSessions(['s']);
  assert.deepEqual(stats.recentUsage('s').map(row=>row.usage?.inputTokens),[2]);
  assert.deepEqual(stats.recentUsage('s:nested').map(row=>row.usage?.inputTokens),[90]);
});

test('stale workspace dispatch recovery preserves the original task and ignores worker-supplied ownership',async t=>{
  const {store,stats}=await fixture(t),repos=store.repositories();
  const media=new MediaService(repos,new Assets(repos));
  const task=withUsageTask('scheduled',()=>currentUsageTask()!);
  const workspace=path.join(store.home,'workspace'),directory=path.join(workspace,'.bot','jobs','owned');
  await mkdir(directory,{recursive:true});
  seedMediaJob(store,'owned',{id:'owned',scope:'owned',botId:'qq',workspace,directory,task,state:'interrupted',provider:'test'});
  await writeFile(path.join(directory,'model-usage.json'),JSON.stringify([
    {id:'one',attempted:true,at:now-1,task:{id:'untrusted'},botId:'weixin',model:'actual',usage:{prompt_tokens:20,completion_tokens:5}},
    {id:'two',attempted:true,at:now-1},
  ]));
  await withUsageTask('chat',()=>media.cleanupStaleJobs());
  assert.ok(store.jobs.findJob('owned')?.cleanedAt);
  assert.equal(store.jobs.findJob('owned')?.modelCalls?.[0].task?.id,task.id);
  stats.migrateLegacy();
  const result=stats.query({kind:'media'});
  assert.equal(result.summary.calls,2);
  assert.equal(result.summary.unknownUsageCalls,1);
  assert.equal(result.tasks[0].id,task.id);
  assert.equal(result.tasks[0].origin,'scheduled');
  assert.equal(result.tasks[0].botId,'qq');
  assert.equal(result.tasks[0].knownTokens,25);
});

test('a dispatch records the channel owner and task before launching the worker',async t=>{
  const {store,stats}=await fixture(t),repos=store.repositories();
  const binding=store.sessions.binding({botId:'qq',platform:'qq',accountId:'qq',kind:'private',channelId:'user',senderId:'user'});
  const media=new MediaService(repos,new Assets(repos),undefined,undefined,{run:async(job)=>{
    assert.equal(store.jobs.findJob(job.id)?.task?.id,currentUsageTask()?.id);
    assert.equal(store.jobs.findJob(job.id)?.botId,'qq');
    await writeFile(job.usagePath,JSON.stringify([{id:'one',attempted:true,at:now-1}]));
    throw Error('INTERRUPTED');
  }});
  await assert.rejects(withUsageTask('chat',()=>media.run(binding.key,'social_read',store.personas.config('default'),[],
    {url:'https://example.invalid/post'},new AbortController().signal)),/INTERRUPTED/);
  assert.equal(stats.query().tasks[0]?.origin,'chat');
  assert.equal(stats.query().summary.unknownUsageCalls,1);
});

test('stream accounting separates summary recovery and session titles, ignores unrelated sessions and merges replay',async t=>{
  const {store}=await fixture(t);
  const stats=new StatsService(store.statsData,()=>({}),()=>store.bots.bots());
  stats.observeSession('owned','qq');
  const hooks=new Map<string,Function>();
  const ctx:any={on:(key:string,handler:Function)=>hooks.set(key,handler),tools:{guard:()=>{}},effect:()=>{}};
  const repos:any={statsSessions:{sessionExists:(s:string)=>s==='owned',ownedStart:()=>0}};
  new NativeHarness(ctx,repos,{} as any,{} as any,{skills:{} as any,stats});
  const event=(type:string,seq:number,extra={})=>hooks.get('session/event')!({id:'owned'},{
    type,seq,time:Date.now(),data:{compactionId:'bracket',...extra}});
  const run=async(purpose:string,failed=false,sessionId='owned')=>{
    const options={provider:'p',model:'m',sessionId,purpose};
    async function* stream(){if(failed)throw Error('image recovery');yield {type:'usage',usage:usage(5)};}
    for await(const item of hooks.get('llm/stream')!(options,stream))assert.equal(item.type,'usage');
  };
  await withUsageTask('chat',async()=>{
    event('compaction/start',1);
    await assert.rejects(run('compaction',true),/image recovery/);
    await run('compaction');
    event('compaction/summary',2,{llmStreamCall:true,usage:usage(5),model:'m',provider:'p'});
    event('compaction/end',3);
    await run('session-title');
    await run('session-title',false,'unowned');
  });
  stats.migrateLegacy();
  const result=stats.query({range:'all'});
  assert.equal(result.taskCount,1);
  assert.equal(result.tasks[0].calls,3);
  assert.equal(result.summary.unknownUsageCalls,1);
  assert.equal(result.summary.knownTokens,30);
  assert.equal(stats.query({range:'all',kind:'session-title'}).summary.calls,1);
});

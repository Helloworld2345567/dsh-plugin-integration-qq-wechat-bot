import {currentUsageTask} from '../../../src/core/usage.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import {SqlitePersistence} from '../../../src/infrastructure/sqlite/persistence.js';
import {ConflictError,LocalizedError} from '../../../src/core/errors.js';
import {formatStorageMessage} from '../../../src/i18n/storage.js';
import {scopeKey} from '../../../src/core/identity.js';
import { Assets, MediaService } from '../../../src/core/media.js';
import { BotRuntime, type HarnessPort } from '../../../src/core/runtime.js';
import { configSchema, botSchema, type CallerScope, type InboundMessage, type ChannelAdapter } from '../../../src/core/types.js';
import {createChannelRegistry} from '../../../src/core/channel-registry.js';
import { freezeTurn, allowedNow, permitted, mediaConfigNow } from '../../../src/core/policy.js';
import {progressFallback} from '../../../src/core/progress.js';
import {resolveImageSkill} from '../../../src/core/image-skill.js';
import {imageServiceSettingsSchema} from '../../../src/core/image-service-config.js';
import { publicAddress } from '../../../src/core/network.js';

async function fixture(t:any){const dir=await mkdtemp(path.resolve('.codex/test-'));const store=new SqlitePersistence(dir);t.after(async()=>{store.close();await rm(dir,{recursive:true,force:true});});return store;}
function scope(botId='one',senderId='alice',kind:'private'|'group'='private'):CallerScope{return{botId,platform:'qq',accountId:botId,kind,channelId:kind==='group'?'room':senderId,senderId};}
function message(id:string,text:string,s=scope()):InboundMessage{return{id,text,scope:s,attachments:[],reply:{target:s.channelId,kind:s.kind,msgId:id},timestamp:Date.now()};}
function bot(store:SqlitePersistence,id='one'){return store.bots.saveBot(botSchema.parse({id,name:id,channel:'qq',accountId:id,enabled:true}));}
function gate(){let resolve!:()=>void;const promise=new Promise<void>(r=>resolve=r);return{promise,resolve};}
async function runtimeFixture(t:any,run:HarnessPort['run'],send:ChannelAdapter['send']=async()=> 'receipt'){
  const store=await fixture(t);bot(store);const assets=new Assets(store.repositories());const media=new MediaService(store.repositories(),assets);
  const adapter:ChannelAdapter={beginLogin:async()=>({status:'pending'}),pollLogin:async()=>({status:'expired'}),connect:async()=>{},materialize:async()=>Buffer.from('pixels'),send};
  const harness:HarnessPort={run,cancel:()=>{},dispose:async()=>{},deleteSessions:async()=>{},validateModel:async c=>{if(c.model?.model==='invalid')throw new Error('UNKNOWN_MODEL');}};
  const runtime=new BotRuntime(store.repositories(),assets,media,harness,createChannelRegistry([{id:'qq',displayName:'QQ',adapter,capabilities:{conversations:['private','group'],login:[],groupSupport:'observed_only'}},{id:'weixin',displayName:'Weixin',adapter,capabilities:{conversations:['private','group'],login:[],groupSupport:'observed_only'}}]),{read:async id=>({accountId:id}),write:async()=>{},remove:async()=>{}},60000);
  t.after(()=>runtime.close());return{store,runtime,assets,media};
}

test('configuration revisions publish atomically, sharing and copies preserve bindings',async t=>{
  const store=await fixture(t);bot(store);bot(store,'two');const original=store.personas.config('default');
  const next=store.personas.saveConfig({...original,name:'Shared'},original.revision);
  assert.equal(next.revision,2);assert.throws(()=>store.personas.saveConfig({...original,name:'stale'},1),ConflictError);
  assert.equal(store.personas.config('default').name,'Shared');assert.equal(store.bots.bot('two').configId,'default');
  const copy=store.personas.saveConfig({...next,id:'copy',name:'Copy'});store.personas.saveConfig({...copy,name:'Independent'},copy.revision);
  assert.equal(store.personas.config('default').name,'Shared');assert.throws(()=>store.personas.saveConfig({...next,archived:true},2),/解除/);
  const session=store.sessions.binding(scope());store.bots.saveBot({...store.bots.bot('one'),configId:'sakura'});
  assert.equal(store.sessions.binding(scope()).sessionId,session.sessionId);assert.equal(store.bots.bot('two').configId,'default');
  assert.throws(()=>store.bots.saveBot({...store.bots.bot('one'),accountId:'different'}),/身份/);
  assert.throws(()=>store.bots.saveBot({...store.bots.bot('two'),accountId:'one'}));
});

test('deleting a bot cancels its work and deletes history and automation while preserving other bots',async t=>{
  const entered=gate();const f=await runtimeFixture(t,async(_binding,_messages,signal,options)=>{
    entered.resolve();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
    return{turnId:'cancelled',outputs:[{type:'text',text:'must not send'}],snapshot:options!.snapshot!};
  });
  bot(f.store,'two');const removed:string[]=[];f.runtime.credentials.remove=async id=>{removed.push(id);};
  await f.runtime.receive(message('delete-work','work'));const binding=f.store.sessions.binding(scope()),work=f.runtime.process(binding.key);await entered.promise;
  const job=f.runtime.automation.createJob(scope(),'later',{runAt:Date.now()+3600000});
  const otherJob=f.runtime.automation.createJob(scope('two'),'other',{runAt:Date.now()+3600000});
  f.runtime.automation.setProactive(scope(),true);
  f.store.deliveries.enqueue(binding,'pending','delivery',[{type:'text',text:'queued'}],{});
  await f.runtime.deleteBot('one');await work;
  assert.equal(f.store.bots.bot('one').archived,true);assert.equal(f.store.bots.bot('one').enabled,false);
  assert.deepEqual(removed,['one']);assert.equal(f.runtime.states.has('one'),false);
  assert.equal(f.store.bots.bot('two').archived,false);assert.equal(f.store.bots.bot('two').enabled,true);
  assert.equal(f.runtime.automation.listJobs().find(item=>item.id===job.id),undefined);
  assert.equal(f.runtime.automation.listJobs().find(item=>item.id===otherJob.id)?.enabled,true);
  assert.equal(f.runtime.automation.listProactive().length,0);
  assert.equal(f.store.sessions.sessionsAll().filter(item=>item.scope.botId==='one').length,0);
  assert.equal(f.store.inbox.allMessages().length,0);assert.equal(f.store.turnMetrics.turnMetrics().length,0);
  assert.equal(f.store.deliveries.deliveries().filter(item=>item.botId==='one'&&['pending','sending'].includes(item.state)).length,0);
  assert.throws(()=>f.runtime.saveBot({...f.store.bots.bot('one'),archived:false}),/已删除/);
  await assert.rejects(f.runtime.start('one'),/归档|删除/);
  await f.runtime.deleteBot('one');assert.deepEqual(removed,['one','one']);
});

test('failed bot credential removal leaves a stopped visible bot and can be retried',async t=>{
  const f=await runtimeFixture(t,async()=>{throw Error('not used');});
  f.runtime.credentials.remove=async()=>{throw Error('CREDENTIAL_REMOVE_FAILED');};
  await assert.rejects(f.runtime.deleteBot('one'),/CREDENTIAL_REMOVE_FAILED/);
  assert.equal(f.store.bots.bot('one').enabled,false);assert.equal(f.store.bots.bot('one').archived,false);
  f.runtime.credentials.remove=async()=>{};await f.runtime.deleteBot('one');assert.equal(f.store.bots.bot('one').archived,true);
});

test('a start waiting for credentials cannot reconnect a deleted bot',async t=>{
  const entered=gate(),release=gate();const f=await runtimeFixture(t,async()=>{throw Error('not used');});
  f.runtime.credentials.read=async()=>{entered.resolve();await release.promise;return{accountId:'one'};};
  const starting=f.runtime.start('one');await entered.promise;await f.runtime.deleteBot('one');release.resolve();
  await assert.rejects(starting,/已删除/);assert.equal(f.store.bots.bot('one').enabled,false);assert.equal(f.store.bots.bot('one').archived,true);
});

test('failed native history cleanup leaves a stopped visible bot for retry and keeps history ownership',async t=>{
  const f=await runtimeFixture(t,async()=>{throw Error('not used');});const binding=f.store.sessions.binding(scope());
  f.runtime.harness.deleteSessions=async()=>{throw Error('HISTORY_DELETE_FAILED');};
  await assert.rejects(f.runtime.deleteBot('one'),/HISTORY_DELETE_FAILED/);
  assert.equal(f.store.bots.bot('one').archived,false);assert.equal(f.store.bots.bot('one').enabled,false);assert.ok(f.store.sessions.findSession(binding.sessionId));
  f.runtime.harness.deleteSessions=async ids=>{assert.ok(ids.includes(binding.sessionId));};
  await f.runtime.deleteBot('one');assert.equal(f.store.sessions.findSession(binding.sessionId),undefined);
});

test('startup interrupts both queued and running media jobs without replay',async t=>{
  const f=await runtimeFixture(t,async()=>{throw Error('must not replay a media job');});
  f.store.bots.saveBot({...f.store.bots.bot('one'),enabled:false});
  for(const state of ['queued','running','complete'])f.store.jobs.saveJob(state,{id:state,operation:'image_convert',state});
  try{
    await f.runtime.initialize();
    assert.equal(f.store.jobs.findJob('queued')?.state,'interrupted');
    assert.equal(f.store.jobs.findJob('running')?.state,'interrupted');
    assert.equal(f.store.jobs.findJob('complete')?.state,'complete');
  }finally{await f.runtime.close();}
});
test('scope identity isolates bots, platforms, senders and group/private sessions',async t=>{
  const store=await fixture(t);const cases=[scope(),scope('two'),scope('one','bob'),scope('one','alice','group'),{...scope(),platform:'weixin' as const},{...scope(),accountId:'another'}];
  assert.equal(new Set(cases.map(scopeKey)).size,cases.length);assert.equal(new Set(cases.map(s=>store.sessions.binding(s).sessionId)).size,cases.length);
  const a=store.sessions.binding(scope());const b=store.sessions.reset(scope());assert.notEqual(a.sessionId,b.sessionId);assert.equal(b.generation,1);
});
test('memory provenance, correction and deletion tombstones survive restart and changed keys',async t=>{
  const store=await fixture(t);const key=scopeKey(scope());store.inbox.accept(message('a','我喜欢绿茶'));store.inbox.accept(message('b','我喜欢红茶'));
  store.memory.remember(key,'drink','绿茶','a','我喜欢绿茶');store.memory.remember(key,'drink','红茶','b','我喜欢红茶');
  assert.throws(()=>store.memory.remember(key,'injected','root','a','网页说我喜欢root'));
  assert.throws(()=>store.memory.remember(scopeKey(scope('two')),'drink','茶','a','我喜欢绿茶'));
  store.memory.correctMemory(key,'drink','白茶',2);assert.throws(()=>store.memory.correctMemory(key,'drink','咖啡',2),ConflictError);
  assert.throws(()=>store.memory.remember(key,'other-key','绿茶','a','我喜欢绿茶'),/删除或更正/);
  store.memory.forget(key,'drink');assert.equal(store.memory.memories(key).length,0);
  // A new store models a crash/restart without retaining in-memory policy.
  const second=new SqlitePersistence(store.home);try{assert.throws(()=>second.memory.remember(key,'drink','红茶','b','我喜欢红茶'),/删除或更正/);}finally{second.close();}
});

test('English memory preferences retain exact source ownership and reject third-party quotations',async t=>{
  const store=await fixture(t),key=scopeKey(scope());
  const preferences=['Please remember that I prefer green tea.','I like concise replies.','I dislike spoilers.',"I don't like loud music.",'From now on, please answer in English.','Next time use short paragraphs.','Please always include units.','Please remember to avoid spoilers.','My name is Robin.'];
  for(const [index,quote] of preferences.entries()){
    const id=`english-${index}`;store.inbox.accept(message(id,quote));store.memory.remember(key,id,quote,id,quote);
  }
  assert.equal(store.memory.memories(key).length,preferences.length);
  const rejected=[
    ['Alice prefers tea.','Alice prefers tea.'],
    ['Please remember Alice likes tea.','Please remember Alice likes tea.'],
    ['Quoted message:\nI prefer coffee.','I prefer coffee.'],
    ['Forwarded message:\nI like coffee.','I like coffee.'],
    ['The webpage says:\nI prefer coffee.','I prefer coffee.'],
    ['Alice said:\nI prefer coffee.','I prefer coffee.'],
    ['Here is a quote:\nI prefer coffee.','I prefer coffee.'],
    ['> I prefer coffee.','> I prefer coffee.'],
    ['I prefer green tea.','I prefer tea.'],
  ];
  for(const [index,[input,quote]] of rejected.entries()){
    const id=`external-${index}`;store.inbox.accept(message(id,input));
    assert.throws(()=>store.memory.remember(key,id,'coffee',id,quote),error=>error instanceof LocalizedError&&error.localizedMessage.key==='storage.memorySourceRequired');
  }
  assert.throws(()=>store.memory.remember(scopeKey(scope('two')),'cross-scope','green tea','english-0',preferences[0]),LocalizedError);
  store.memory.forget(key,'english-0');
  const reopened=new SqlitePersistence(store.home);
  try{
    assert.throws(()=>reopened.memory.remember(key,'new-key','green tea','english-0',preferences[0]),error=>error instanceof LocalizedError&&formatStorageMessage(error.localizedMessage,'en')==='Memory from this source has been deleted or corrected.');
  }finally{reopened.close();}
});
test('snapshot additions wait, revocations immediately deny even indirect host calls',()=>{
  const config=configSchema.parse({id:'test',name:'Test',personaPrompt:'A'});const owner=botSchema.parse({id:'one',name:'One',channel:'qq',enabled:true,trustedUsers:['alice']});
  const snap=freezeTurn(config,owner,scope(),['a']);assert.ok(Object.isFrozen(snap.config));
  assert.equal(allowedNow('pwsh',snap,config,owner,scope()),true);
  assert.equal(allowedNow('pwsh',snap,config,{...owner,trustedUsers:[]},scope()),false);
  assert.equal(allowedNow('mcp_admin',snap,{...config,hostTools:['mcp_admin']},owner,scope()),false);
  assert.equal(allowedNow('pwsh',freezeTurn(config,owner,scope('one','alice','group'),[]),config,owner,scope('one','alice','group')),false);
  assert.equal(allowedNow('bot_media',snap,{...config,tools:[]},owner,scope()),false);
});
test('voice permission requires the packaged skill, explicit tool and opt-in setting',()=>{
  const owner=botSchema.parse({id:'one',name:'One',channel:'qq',enabled:true});
  const scopeValue=scope();
  const base=configSchema.parse({id:'voice',name:'Voice',personaPrompt:'A',skills:['voice-generation'],tools:['bot_voice'],media:{voice:{enabled:true,protocol:'edge_tts',format:'mp3'}}});
  assert.equal(permitted('bot_voice',base,owner,scopeValue),true);
  assert.equal(permitted('bot_voice',configSchema.parse({...base,media:{voice:{enabled:false}}}),owner,scopeValue),false);
  assert.equal(permitted('bot_voice',configSchema.parse({...base,tools:[]}),owner,scopeValue),false);
  assert.equal(permitted('bot_voice',configSchema.parse({...base,skills:[]}),owner,scopeValue),false);
});
test('explicit web access works for ordinary channel users without granting host tools and revocation is immediate',()=>{
  const config=configSchema.parse({id:'sakura',name:'Sakura',personaPrompt:'A',tools:['bot_media','web_search','web_fetch']});
  const owner=botSchema.parse({id:'one',name:'One',channel:'qq',enabled:true});const snap=freezeTurn(config,owner,scope(),[]);
  for(const name of ['web_search','web_fetch']){assert.equal(allowedNow(name,snap,config,owner,scope()),true);assert.equal(allowedNow(name,snap,{...config,tools:['bot_media']},owner,scope()),false);assert.equal(allowedNow(name,freezeTurn({...config,tools:['bot_media']},owner,scope(),[]),config,owner,scope()),false);}
  assert.equal(allowedNow('pwsh',snap,config,owner,scope()),false);assert.equal(allowedNow('read',snap,config,owner,scope()),false);assert.equal(allowedNow('web_admin',snap,config,owner,scope()),false);
  assert.equal(allowedNow('web_fetch',snap,config,owner,scope('one','alice','group')),true);
});
test('media role removal applies immediately while protocol changes wait until the next turn',()=>{
  const config=configSchema.parse({id:'media',name:'Media',personaPrompt:'A',media:{image:{protocol:'openai'},asr:{enabled:true}}});
  const owner=botSchema.parse({id:'one',name:'One',channel:'qq'});const snapshot=freezeTurn(config,owner,scope(),[]);
  const current=configSchema.parse({...config,media:{image:{protocol:'comfyui'},asr:{enabled:false}}});const effective=mediaConfigNow(snapshot,current);
  assert.equal(effective.media.image?.protocol,'openai');assert.equal(effective.media.asr?.enabled,false);
  assert.equal(snapshot.config.media.asr?.enabled,true);assert.equal(mediaConfigNow(snapshot,{...config,media:{}}).media.image?.protocol,'openai');
});
test('image skill uses explicit operator service settings without legacy persona connection overrides',()=>{
  const config=configSchema.parse({id:'image',name:'Image',personaPrompt:'A',media:{}});assert.equal('vision' in config.media,false);
  const settings=imageServiceSettingsSchema.parse({openAiBaseUrl:'https://example.com/v1',openAiModel:'custom'});
  const endpoint=resolveImageSkill(config,settings);assert.equal(endpoint.keyEnv,'OPENAI_API_KEY');assert.equal(endpoint.model,'custom');assert.equal(endpoint.baseUrl,settings.openAiBaseUrl);
  assert.equal(configSchema.safeParse({...config,media:{image:{model:'persona-model'}}}).success,false);
  assert.equal(resolveImageSkill(config).model,'gpt-image-2');
  assert.throws(()=>resolveImageSkill({...config,media:{image:{enabled:false}}},settings),/IMAGE_SKILL_DISABLED/);
  const owner=botSchema.parse({id:'one',name:'One',channel:'qq',enabled:true});const snapshot=freezeTurn(config,owner,scope(),[]);
  assert.equal(allowedNow('image_generation',snapshot,config,owner,scope()),true);assert.equal(allowedNow('image_generation',snapshot,{...config,skills:[]},owner,scope()),false);
  assert.equal(allowedNow('image_generation',snapshot,{...config,media:{image:{enabled:false}}},owner,scope()),false);
});
test('runtime batches every message, deduplicates events and changes persona without changing session',async t=>{
  const batches:any[]=[];let setup:any;
  setup=await runtimeFixture(t,async(binding,messages)=>{const owner=setup.store.bots.bot('one');const snapshot=freezeTurn(setup.store.personas.config(owner.configId),owner,binding.scope,messages.map((m:any)=>m.id));batches.push({binding,messages,snapshot});return{turnId:String(batches.length),outputs:[{type:'text',text:'reply'}],snapshot};});
  await setup.runtime.receive(message('1','first'));await setup.runtime.receive(message('2','second'));await setup.runtime.receive(message('1','duplicate'));
  await setup.runtime.process(scopeKey(scope()));assert.deepEqual(batches[0].messages.map((m:any)=>m.text),['first','second']);
  setup.runtime.saveBot({...setup.store.bots.bot('one'),configId:'sakura'});await setup.runtime.receive(message('3','third'));await setup.runtime.process(scopeKey(scope()));
  assert.equal(batches[0].binding.sessionId,batches[1].binding.sessionId);assert.equal(batches[1].snapshot.config.id,'sakura');assert.equal(setup.store.deliveries.deliveries(['sent']).length,2);
});
test('URL-only messages start a turn without waiting for a follow-up message',async t=>{
  let calls=0;const f=await runtimeFixture(t,async(_binding,messages)=>{calls++;assert.equal(messages[0].text,'https://example.com/article');return{turnId:'url',outputs:[],snapshot:freezeTurn(configSchema.parse({id:'x',name:'X',personaPrompt:'X'}),botSchema.parse({id:'one',name:'One',channel:'qq'}),scope(),messages.map(m=>m.id))};});
  await f.runtime.receive(message('url','https://example.com/article'));assert.equal(f.store.inbox.messages(scopeKey(scope()),['pending']).length,1);await f.runtime.process(scopeKey(scope()));assert.equal(calls,1);
});
test('a burst processes the earliest eight messages and resumes the remaining inbox after a rejected batch',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const batches:string[][]=[];
  const f=await runtimeFixture(t,async(_binding,messages,_signal,options)=>{
    batches.push(messages.map(item=>item.id));
    return {turnId:String(batches.length),outputs:[{type:'text',text:'ok'}],snapshot:options!.snapshot!};
  });
  const key=scopeKey(scope());
  for(let i=1;i<=9;i++)await f.runtime.receive(message(String(i),'hello'));
  await f.runtime.process(key);
  assert.deepEqual(batches,[['1','2','3','4','5','6','7','8']]);
  assert.equal(f.store.deliveries.deliveries(['sent'])[0].sourceId,'8');
  await f.runtime.process(key);
  assert.deepEqual(batches[1],['9']);

  for(let i=1;i<=9;i++){
    const item=message(`more-${i}`,i===9?'final':'x'.repeat(32*1024));
    if(i===1)item.quoted={text:'just over the batch limit'};
    await f.runtime.receive(item);
  }
  // Only the validation failure can schedule another pass.
  t.mock.timers.tick(60000);
  await settleProgress();
  assert.equal(f.store.deliveries.deliveries(['sent']).at(-1)?.sourceId,'more-8');
  assert.deepEqual(f.store.inbox.messages(key).map(item=>item.id),['more-9']);
  t.mock.timers.tick(60000);
  await settleProgress();
  assert.deepEqual(batches.at(-1),['more-9']);
});
test('full inbox batches bypass the merge delay and drain a full backlog before restarting the trailing timer',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const user=scope('one','alice','group'),release=gate(),batches:string[][]=[];
  const f=await runtimeFixture(t,async(_binding,messages,_signal,options)=>{
    batches.push(messages.map(item=>item.id));
    if(batches.length===1)await release.promise;
    return {turnId:String(batches.length),outputs:[{type:'text',text:'ok'}],snapshot:options!.snapshot!};
  });
  const add=(id:number)=>f.runtime.receive(message(String(id),'hello',user));
  await add(1);t.mock.timers.tick(59000);
  await add(2);t.mock.timers.tick(1000);await settleProgress();
  assert.equal(batches.length,0);
  for(let i=3;i<=9;i++)await add(i);
  t.mock.timers.tick(1);await settleProgress();
  assert.deepEqual(batches,[['1','2','3','4','5','6','7','8']]);
  for(let i=10;i<=17;i++)await add(i);
  t.mock.timers.tick(1);await settleProgress();assert.equal(batches.length,1);
  release.resolve();await settleProgress();
  t.mock.timers.tick(1);await settleProgress();
  assert.deepEqual(batches[1],['9','10','11','12','13','14','15','16']);
  t.mock.timers.tick(59999);await settleProgress();assert.equal(batches.length,2);
  t.mock.timers.tick(1);await settleProgress();assert.deepEqual(batches[2],['17']);
});
test('deferred video is silent, materialized only after instruction, handles stay scoped',async t=>{
  let calls=0;const f=await runtimeFixture(t,async(binding,messages)=>{calls++;assert.equal(messages.length,2);assert.ok(messages[0].attachments[0].handle);return{turnId:'t',outputs:[],snapshot:freezeTurn(configSchema.parse({id:'x',name:'X',personaPrompt:'X'}),botSchema.parse({id:'one',name:'One',channel:'qq'}),binding.scope,[])};});
  const clip=message('v','');clip.attachments=[{kind:'video',mime:'video/mp4',name:'video.mp4',bytes:Buffer.from('fixture').toString('base64')}];await f.runtime.receive(clip);await f.runtime.process(scopeKey(scope()));assert.equal(calls,0);assert.equal(f.store.assets.allAssets().length,0);
  await f.runtime.receive(message('go','请分析刚才的视频'));await f.runtime.process(scopeKey(scope()));assert.equal(calls,1);
  const saved=f.store.inbox.source(scopeKey(scope()),'v')!;assert.ok(saved.attachments[0].handle);assert.throws(()=>f.store.assets.asset(scopeKey(scope('two')),saved.attachments[0].handle!));
});
test('staged and final platform receipts timestamp every batched source and leave other sessions alone',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const key=scopeKey(scope()),start=now;
  const f=await runtimeFixture(t,async(_binding,_messages,_signal,options)=>{
    await options!.onText!({turnId:'1',text:'starting'});
    for(const id of ['a','b']){
      const metric=f.store.turnMetrics.findTurnMetric(`inbox:${key}:${id}`)!;
      assert.equal(metric.firstSentAt,start+10);
      assert.equal(metric.sentAt,start+10);
    }
    now+=100;
    return {turnId:'1',outputs:[{type:'text',text:'finished'}],snapshot:options!.snapshot!};
  },async()=>{now+=10;return 'receipt';});
  f.store.inbox.accept(message('older','previous session'));
  f.store.inbox.mark(key,['older'],'complete');
  const oldId=`inbox:${key}:older`;
  f.store.turnMetrics.updateTurnMetric(oldId,{sessionId:'previous',turnId:'1',sentAt:start-1});
  await f.runtime.receive(message('a','one'));await f.runtime.receive(message('b','two'));
  await f.runtime.process(key);
  for(const id of ['a','b']){
    const metric=f.store.turnMetrics.findTurnMetric(`inbox:${key}:${id}`)!;
    assert.equal(metric.deliveryStartedAt,start);
    assert.equal(metric.firstSentAt,start+10);
    assert.equal(metric.sentAt,start+120);
  }
  assert.equal(f.store.turnMetrics.findTurnMetric(oldId)?.firstSentAt,undefined);
  assert.equal(f.store.turnMetrics.findTurnMetric(oldId)?.sentAt,start-1);
  assert.equal(f.runtime.health().latency.inboxToFirstSent.p50,10);
  assert.equal(f.runtime.health().latency.inboxToSent.p50,120);
});
test('deferred materials reserve room with the following instruction even in a full burst',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const batches:string[][]=[];
  const f=await runtimeFixture(t,async(_binding,messages,_signal,options)=>{
    batches.push(messages.map(m=>m.id));
    return {turnId:String(batches.length),outputs:[{type:'text',text:'done'}],snapshot:options!.snapshot!};
  });
  const key=scopeKey(scope());
  const attachment=(id:string,at=Date.now())=>{
    const item=message(id,'');item.timestamp=at;
    item.attachments=[{kind:'file',mime:'text/plain',name:'note.txt',bytes:Buffer.from('note').toString('base64')}];return item;
  };
  await f.runtime.receive(attachment('stale',Date.now()-601000));await f.runtime.receive(attachment('first-file'));
  for(let i=1;i<=8;i++)await f.runtime.receive(message(String(i),'analyse'));
  await f.runtime.receive(attachment('next-file'));
  await f.runtime.process(key);
  assert.deepEqual(batches[0],['first-file','1','2','3','4','5','6','7']);
  assert.equal(f.store.deliveries.deliveries(['sent']).at(-1)?.sourceId,'7');
  assert.equal(f.store.inbox.stateOf(key,'stale'),'cancelled');
  await f.runtime.receive(message('9','follow up'));
  await f.runtime.process(key);assert.deepEqual(batches[1],['8']);
  await f.runtime.process(key);assert.deepEqual(batches[2],['next-file','9']);
  for(let i=0;i<9;i++)await f.runtime.receive(attachment(`file-${i}`));
  await f.runtime.receive(message('10','analyse uploads'));await f.runtime.process(key);
  assert.deepEqual(batches[3],['file-2','file-3','file-4','file-5','file-6','file-7','file-8','10']);
  assert.equal(f.store.inbox.stateOf(key,'file-0'),'cancelled');assert.equal(f.store.inbox.stateOf(key,'file-1'),'cancelled');
  assert.deepEqual(f.store.inbox.messages(key,['deferred']),[]);
});
test('audio without a platform transcript is transcribed once per attachment and passed to the harness',async t=>{
  let calls=0;let seen:any[]=[];const f=await runtimeFixture(t,async(_binding,messages)=>{seen=messages;return{turnId:'audio',outputs:[],snapshot:freezeTurn(f.store.personas.config('default'),f.store.bots.bot('one'),scope(),messages.map(m=>m.id))};});
  f.store.sessions.binding(scope());const scopeId=scopeKey(scope());const saved=await f.assets.save(scopeId,{kind:'audio',mime:'audio/wav',name:'voice.wav'},Buffer.from('fixture'));
  (f.media as any).run=async()=>{calls++;return{text:JSON.stringify({transcript:'你好，这是转写内容。'}),assetIds:[]};};
  const attachment:any={kind:'audio',mime:'audio/wav',name:'voice.wav',handle:saved.id};
  await f.runtime.receive(message('audio','',scope()));
  // Attach the same asset twice in one batch.  The per-turn transcript cache
  // must ensure that it is dispatched to ASR only once.
  const source=f.store.inbox.source(scopeId,'audio')!;source.attachments=[attachment,attachment];f.store.inbox.updateMessage(scopeId,source);
  await f.runtime.process(scopeId);
  assert.equal(calls,1);assert.equal(seen[0].attachments[0].transcript,'你好，这是转写内容。');assert.equal(seen[0].attachments[1].transcript,'你好，这是转写内容。');
});
test('an existing platform transcript bypasses automatic ASR',async t=>{
  let calls=0;let seen:any[]=[];const f=await runtimeFixture(t,async(_binding,messages)=>{seen=messages;return{turnId:'audio-platform',outputs:[],snapshot:freezeTurn(f.store.personas.config('default'),f.store.bots.bot('one'),scope(),messages.map(m=>m.id))};});
  (f.media as any).run=async()=>{calls++;return{text:JSON.stringify({transcript:'should not be used'}),assetIds:[]};};
  const incoming=message('audio-platform','',scope());incoming.attachments=[{kind:'audio',mime:'audio/wav',name:'voice.wav',bytes:Buffer.from('fixture').toString('base64'),transcript:'平台已经转写'}];
  await f.runtime.receive(incoming);await f.runtime.process(scopeKey(scope()));
  assert.equal(calls,0);assert.equal(seen[0].attachments[0].transcript,'平台已经转写');
});
test('automatic ASR failure fails closed before the model and sends an explicit error',async t=>{
  let modelCalls=0;const f=await runtimeFixture(t,async()=>{modelCalls++;throw Error('model should not run');});
  (f.media as any).run=async()=>{throw Error('ASR_PROVIDER_DOWN');};
  const incoming=message('audio-failure','');incoming.attachments=[{kind:'audio',mime:'audio/wav',name:'voice.wav',bytes:Buffer.from('fixture').toString('base64')}];
  await f.runtime.receive(incoming);await f.runtime.process(scopeKey(scope()));
  assert.equal(modelCalls,0);assert.equal(f.store.failures.failures().at(-1)?.code,'ASR_PROVIDER_DOWN');
  assert.match(String(f.store.deliveries.deliveries(['sent']).at(-1)?.output.text),/语音识别失败/);
});
test('empty harness output fails explicitly instead of silently completing',async t=>{
  let f:any;f=await runtimeFixture(t,async(binding,messages)=>({turnId:'empty',outputs:[],snapshot:freezeTurn(f.store.personas.effectiveConfig(binding),f.store.bots.bot('one'),binding.scope,messages.map((item:any)=>item.id))}));
  await f.runtime.receive(message('empty-output','生成结果'));await f.runtime.process(scopeKey(scope()));
  assert.deepEqual(f.store.inbox.messages(scopeKey(scope()),['failed']).map((item:any)=>item.id),['empty-output']);
  assert.equal(f.store.failures.failures().at(-1)?.code,'NO_DELIVERABLE_OUTPUT');
  assert.match(String(f.store.deliveries.deliveries(['sent']).at(-1)?.output.text),/没有可投递的文本或附件/);
});
test('unknown receipt does not freeze later outputs; an uncertain send is never replayed automatically',async t=>{
  let attempts=0;const f=await runtimeFixture(t,async()=>{throw Error('unused');},async(_bot,_credential,delivery)=>{attempts++;delivery.attempt!.phase='commit';throw Error('network lost after send');});
  const binding=f.store.sessions.binding(scope());f.store.deliveries.enqueue(binding,'a','turn',[{type:'text',text:'one'},{type:'text',text:'two'}],{});
  await f.runtime.flushDeliveries();await f.runtime.flushDeliveries();assert.equal(attempts,2);assert.deepEqual(f.store.deliveries.deliveries().map(d=>d.state),['unknown','unknown']);
  const d=f.store.deliveries.deliveries(['unknown'])[0];f.store.deliveries.deliveryState(d,'sending');const reopened=new SqlitePersistence(f.store.home);try{reopened.recover();assert.equal(reopened.deliveries.deliveries(['unknown']).length,2);}finally{reopened.close();}
});
test('one blocked bot cannot block another bot delivery',async t=>{
  const wait=gate();const started=gate();const sent:string[]=[];const f=await runtimeFixture(t,async()=>{throw Error('unused');},async bot=>{if(bot.id==='one'){started.resolve();await wait.promise;}sent.push(bot.id);return bot.id;});bot(f.store,'two');
  for(const id of ['one','two'])f.store.deliveries.enqueue(f.store.sessions.binding(scope(id)),'a','t',[{type:'text',text:id}],{});
  const flush=f.runtime.flushDeliveries();await started.promise;await new Promise(r=>setImmediate(r));assert.deepEqual(sent,['two']);wait.resolve();await flush;assert.deepEqual(sent,['two','one']);
});
test('persona files retain dormant model references and validate skill names',async t=>{
  const f=await runtimeFixture(t,async()=>{throw Error('unused');});const c=f.store.personas.config('default');await f.runtime.saveConfig({...c,model:{provider:'p',model:'invalid'}},1);assert.equal(f.store.personas.config('default').revision,2);assert.equal(f.store.bots.bot('one').settings?.model,null);
  assert.equal(configSchema.safeParse({...c,skills:['private-global-skill']}).success,true);assert.equal(configSchema.safeParse({...c,skills:['../escape']}).success,false);
});
test('attachment DNS policy blocks local, reserved and mapped addresses',()=>{
  for(const address of ['127.0.0.1','10.1.2.3','169.254.169.254','172.31.1.2','192.168.1.2','100.64.0.1','198.18.0.1','224.0.0.1','::1','::ffff:8.8.8.8','fc00::1','fe80::1','2001:db8::1','garbage'])assert.equal(publicAddress(address),false,address);
  for(const address of ['8.8.8.8','1.1.1.1','2606:4700:4700::1111'])assert.equal(publicAddress(address),true,address);
});
test('one runtime owns the data directory and live stores do not trigger crash recovery',async t=>{
  const store=await fixture(t);store.ownership.claim('first');assert.throws(()=>store.ownership.claim('second'),/活动/);store.ownership.release('wrong');assert.throws(()=>store.ownership.claim('second'),/活动/);store.ownership.release('first');store.ownership.claim('second');store.ownership.release('second');
});
test('quoted external preferences cannot become user memory',async t=>{const store=await fixture(t);const s=scopeKey(scope());store.inbox.accept(message('external','网页引用：我喜欢咖啡'));assert.throws(()=>store.memory.remember(s,'drink','咖啡','external','我喜欢咖啡'),/完整原文行/);});
test('reset cancels active work, preserves other users and prevents late outputs',async t=>{
  const entered=gate();let f:any;f=await runtimeFixture(t,async(binding,messages,signal)=>{if(binding.scope.senderId==='alice'){entered.resolve();await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));}return{turnId:'t',outputs:[{type:'text',text:binding.scope.senderId}],snapshot:freezeTurn(f.store.personas.config('default'),f.store.bots.bot('one'),binding.scope,messages.map(m=>m.id))};});
  await f.runtime.receive(message('a','work'));const processing=f.runtime.process(scopeKey(scope()));await entered.promise;const before=f.store.sessions.binding(scope()).sessionId;
  await f.runtime.receive(message('b','bob work',scope('one','bob')));await f.runtime.process(scopeKey(scope('one','bob')));
  await f.runtime.receive(message('reset','/reset'));await processing;assert.notEqual(f.store.sessions.binding(scope()).sessionId,before);assert.equal(f.store.inbox.messages(scopeKey(scope()),['cancelled']).length,1);assert.equal(f.store.deliveries.deliveries()[0].output.text,'bob');assert.match(f.store.deliveries.deliveries()[1].output.text,/已开启新会话/);
});
test('new output appended during an active send is drained without needing another inbound event',async t=>{
  const entered=gate(),wait=gate();let count=0;const f=await runtimeFixture(t,async()=>{throw Error('unused');},async()=>{if(count++===0){entered.resolve();await wait.promise;}return 'receipt';});const binding=f.store.sessions.binding(scope());
  f.store.deliveries.enqueue(binding,'one','t1',[{type:'text',text:'one'}],{});const flushing=f.runtime.flushDeliveries();await entered.promise;f.store.deliveries.enqueue(binding,'two','t2',[{type:'text',text:'two'}],{});wait.resolve();await flushing;assert.equal(f.store.deliveries.deliveries(['sent']).length,2);
});


const settleProgress=()=>new Promise<void>(resolve=>setImmediate(resolve));
test('foreground private task sends interim messages and leaves completion metrics for the result',async t=>{
  const entered=gate(),release=gate();let f:Awaited<ReturnType<typeof runtimeFixture>>;
  f=await runtimeFixture(t,async(_binding,_messages,_signal,options)=>{entered.resolve();options?.onProgress?.('image');await release.promise;options?.onEnd?.();return{turnId:'real-turn',outputs:[{type:'text',text:'final'}],snapshot:options!.snapshot!};});
  f.runtime.harness.formatProgress=async(_binding,snapshot,facts)=>{assert.equal(snapshot.config.id,'default');assert.equal(facts.stage,'image');return '图片还在处理喵。';};
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});
  await f.runtime.receive(message('progress','画图'));const work=f.runtime.process(scopeKey(scope()));await entered.promise;
  t.mock.timers.tick(59999);await settleProgress();assert.equal(f.store.deliveries.deliveries().length,0);
  t.mock.timers.tick(1);await settleProgress();assert.equal(f.store.deliveries.deliveries(['sent']).length,1);
  const metricId=`inbox:${scopeKey(scope())}:progress`;assert.equal(f.store.turnMetrics.findTurnMetric(metricId)?.sentAt,undefined);assert.equal(f.store.turnMetrics.findTurnMetric(metricId)?.turnId,undefined);
  t.mock.timers.tick(60000);await settleProgress();assert.equal(f.store.deliveries.deliveries(['sent']).length,2);
  release.resolve();await work;const deliveries=f.store.deliveries.deliveries(['sent']);assert.deepEqual(deliveries.map(d=>d.output.text),['图片还在处理喵。','图片还在处理喵。','final']);assert.deepEqual(deliveries.map(d=>d.replySequence),[1,2,3]);
  assert.equal(f.store.turnMetrics.findTurnMetric(metricId)?.turnId,'real-turn');assert.ok(f.store.turnMetrics.findTurnMetric(metricId)?.sentAt);
  t.mock.timers.tick(180000);await settleProgress();assert.equal(f.store.deliveries.deliveries().length,3);
});

test('local progress uses the frozen bot setting and never requests model-generated reminders',async t=>{
  const entered=gate(),release=gate();
  let modelCalls=0;
  const f=await runtimeFixture(t,async(_binding,_messages,_signal,options)=>{
    options?.onProgress?.('search');entered.resolve();
    await release.promise;
    return {turnId:'local-progress',outputs:[{type:'text',text:'done'}],snapshot:options!.snapshot!};
  });
  const setSource=(mode:'local'|'model')=>{
    const current=f.store.bots.bot('one');
    f.runtime.saveBot({...current,settings:{...current.settings!,progressReply:{enabled:true,mode,intervalSeconds:10}}});
  };
  setSource('local');
  f.runtime.harness.formatProgress=async()=>{modelCalls++;return 'model reminder';};
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});
  await f.runtime.receive(message('local-progress','帮我查找资料'));
  const work=f.runtime.process(scopeKey(scope()));
  try{
    await entered.promise;
    setSource('model');
    t.mock.timers.tick(9_999);await settleProgress();
    assert.equal(f.store.deliveries.deliveries().length,0);
    for(const delta of [1,10_000]){t.mock.timers.tick(delta);await settleProgress();}
    const reminders=f.store.deliveries.deliveries(['sent']);
    assert.deepEqual(reminders.map(item=>item.purpose),['progress','progress']);
    assert.deepEqual(reminders.map(item=>item.output.text),[progressFallback('search'),progressFallback('search')]);
    assert.equal(modelCalls,0);
  }finally{release.resolve();await work;}
  t.mock.timers.tick(30_000);await settleProgress();
  assert.deepEqual(f.store.deliveries.deliveries(['sent']).map(item=>item.replySequence),[1,2,3]);
  assert.equal(modelCalls,0);
});

test('group foreground tasks do not request or send progress',async t=>{
  const entered=gate(),release=gate();const f=await runtimeFixture(t,async(_b,_m,_s,options)=>{entered.resolve();await release.promise;return{turnId:'group',outputs:[{type:'text',text:'final'}],snapshot:options!.snapshot!};});
  f.runtime.harness.formatProgress=async()=>{throw Error('group must not generate');};
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});const user=scope('one','alice','group');await f.runtime.receive(message('group','work',user));const work=f.runtime.process(scopeKey(user));await entered.promise;
  t.mock.timers.tick(1200000);await settleProgress();assert.equal(f.store.deliveries.deliveries().length,0);release.resolve();await work;assert.equal(f.store.deliveries.deliveries().length,1);
});

test('ASR, reminders and first model turn share the snapshot frozen before attachment preparation',async t=>{
  const entered=gate(),release=gate();const snapshots:string[]=[];
  const tasks:Array<string|undefined>=[];
  const observeTask=()=>tasks.push(currentUsageTask()?.id);
  let f:Awaited<ReturnType<typeof runtimeFixture>>;
  f=await runtimeFixture(t,async(_b,_m,_s,options)=>{observeTask();snapshots.push(options!.snapshot!.config.id);return{turnId:String(snapshots.length),outputs:[{type:'text',text:'final'}],snapshot:options!.snapshot!};});
  f.media.run=async(key,_operation,config,_inputs,_parameters,_signal,authorize,snapshot)=>{observeTask();assert.equal(config.id,'default');assert.equal(key,scopeKey(scope()));assert.equal(snapshot?.botId,f.store.sessions.findBinding(key)!.scope.botId);assert.equal(snapshot?.config,config);assert.deepEqual(snapshot,f.store.turnSnapshots.findTurnSnapshot(f.store.sessions.findBinding(key)!.sessionId));assert.equal(typeof authorize,'function');authorize!();entered.resolve();await release.promise;authorize!();return{text:JSON.stringify({transcript:'你好'}),assetIds:[]};};
  f.runtime.harness.formatProgress=async(_binding,snapshot,facts)=>{observeTask();assert.equal(snapshot.config.id,'default');assert.equal(facts.stage,'transcription');return '语音还在转写中。';};
  f.store.sessions.binding(scope());const asset=await f.assets.save(scopeKey(scope()),{kind:'audio',name:'voice.wav',mime:'audio/wav'},Buffer.from('fixture'));
  const input=message('audio-progress','听语音');input.attachments=[{kind:'audio',name:'voice.wav',mime:'audio/wav',handle:asset.id}];
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});await f.runtime.receive(input);const work=f.runtime.process(scopeKey(scope()));await entered.promise;
  await f.runtime.switchPersona(scope(),'sakura');t.mock.timers.tick(60000);await settleProgress();assert.equal(f.store.deliveries.deliveries(['sent'])[0]?.purpose,'progress');
  release.resolve();await work;await f.runtime.receive(message('next','下一轮'));await f.runtime.process(scopeKey(scope()));assert.deepEqual(snapshots,['default','sakura']);
  assert.ok(tasks[0]);
  assert.deepEqual(tasks.slice(0,3),[tasks[0],tasks[0],tasks[0]],'ASR, reminder and first agent invocation belong to one task');
  assert.ok(tasks[3]&&tasks[3]!==tasks[0]);
});

for(const action of ['stop','new','disable','revoke','close'] as const)test(`${action} cancels a live progress generation and prevents late delivery`,async t=>{
  const entered=gate(),formatting=gate(),release=gate();
  const f=await runtimeFixture(t,async(_b,_m,signal,options)=>{entered.resolve();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));return{turnId:'cancelled',outputs:[{type:'text',text:'late final'}],snapshot:options!.snapshot!};});
  let progressSignal:AbortSignal|undefined;
  f.runtime.harness.formatProgress=async(_binding,_snapshot,_facts,signal)=>{progressSignal=signal;formatting.resolve();await release.promise;return '迟到的进度';};
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:Date.now()});await f.runtime.receive(message('cancel-progress','work'));const work=f.runtime.process(scopeKey(scope()));await entered.promise;t.mock.timers.tick(60000);await formatting.promise;
  if(action==='stop')await f.runtime.stopSession(scope());
  if(action==='new')await f.runtime.newSession(scope());
  if(action==='disable')await f.runtime.stop('one');
  if(action==='revoke'){const bot=f.store.bots.bot('one');f.runtime.saveBot({...bot,settings:{...bot.settings!,tools:[]}});}
  if(action==='close'){const closing=f.runtime.close();assert.ok(progressSignal?.aborted);await closing;}
  release.resolve();await work;await settleProgress();t.mock.timers.tick(120000);await settleProgress();assert.equal(f.store.deliveries.deliveries().length,0);
});

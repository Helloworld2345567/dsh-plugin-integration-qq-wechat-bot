import {testServiceProfiles} from '../../fixtures/test-service-profiles.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {NativeHarness} from '../../../src/harness/bridge.js';
import {SqlitePersistence} from '../../../src/infrastructure/sqlite/persistence.js';
import {Assets} from '../../../src/core/media.js';
import {botSchema,configSchema,type CallerScope,type Delivery} from '../../../src/core/types.js';
import {freezeTurn} from '../../../src/core/policy.js';
import {seedAppliedConfig} from '../../fixtures/sqlite-fixtures.js';

async function fixture(t:TestContext){
  const home=await mkdtemp(path.resolve('.codex/delivery-tool-')),store=new SqlitePersistence(home,path.join(home,'personas'));
  t.after(async()=>{store.close();await rm(home,{recursive:true,force:true});});
  const config=configSchema.parse({schemaVersion:4,id:'voice-test',name:'Voice',personaPrompt:'Test',tools:['bot_media','bot_voice','bot_sing','bot_music','bot_send_file','bot_remember'],allowHostTools:true,skills:['voice-generation','singing-conversion','music-download','media-analysis'],media:{voice:{enabled:true,protocol:'edge_tts'},music:{enabled:true,profileRef:{serviceId:'music',profileId:'default'}},singing:{enabled:true,profileRef:{serviceId:'rvc',profileId:'default'}}}});seedAppliedConfig(store,config);
  const bot=store.bots.saveBot(botSchema.parse({id:'bot',name:'Bot',channel:'qq',configId:config.id,enabled:true,trustedUsers:['fixture']}));
  const scope:CallerScope={botId:bot.id,platform:'qq',accountId:'fixture',kind:'private',channelId:'fixture',senderId:'fixture'};
  const binding=store.sessions.binding(scope),assets=new Assets(store.repositories());assets.workspace=async()=>path.join(home,'workspace');
  const audio=await assets.save(binding.key,{kind:'audio',name:'generated.mp3',mime:'audio/mpeg'},Buffer.from('fixture bytes'),'generated-job');
  const tools=new Map<string,any>(),agent={id:'test-agent'};let generated=0;
  const ctx:any={on:()=>{},effect:()=>{},agents:{list:()=>[agent]},tools:{guard:()=>{},schemas:()=>[],definitions:()=>[],get:()=>undefined,setExecutor:()=>()=>{},register:(tool:any)=>{tools.set(tool.name,tool);return()=>tools.delete(tool.name);}}};
  const media:any={run:async()=>{generated++;return{text:'已生成 AI 语音。',assetIds:[audio.id],music:{track:{source:'MiguMusicClient',id:'test-song',title:'Test song',artist:'Test artist',format:'mp3'}}};}};
  const bridge=new NativeHarness(ctx,store.repositories(),assets,media,{skills:{} as any});
  const live:any={binding,snapshot:freezeTurn(config,bot,scope,['request'],testServiceProfiles()),assets:[],voice:{attempted:false},singing:{attempted:false},images:{inFlight:false,completed:false},skills:{},cwd:path.join(home,'workspace')};
  (bridge as any).scoped.set(agent,live);(bridge as any).tools(ctx,live);
  const execute=(name:string,args:any)=>tools.get(name).execute(args,{agent,signal:new AbortController().signal});
  const call=async(name:string,args:any)=>JSON.parse(await execute(name,args));
  const claim=(state:Delivery['state'])=>{store.deliveries.enqueue(binding,'request','original-turn',[{type:'asset',assetId:audio.id}],{});const delivery=store.deliveries.deliveries()[0];store.deliveries.deliveryState(delivery,state,state==='sent'?'receipt':undefined);return delivery;};
  return{store,binding,audio,assets,media,live,tools,execute,call,claim,generated:()=>generated};
}

for(const [sourceMime,targetMime,operation,format] of [['image/jpeg','image/png','image_convert','png'],['video/mp4','image/gif','convert_gif',undefined],['image/png','image/jpeg','image_compress','jpeg']] as const)test(`${operation} sends only its selected output and preserves unrelated attachments`,async t=>{
  const f=await fixture(t),source=await f.assets.save(f.binding.key,{kind:sourceMime.startsWith('video')?'video':'image',name:'source',mime:sourceMime},Buffer.from('source'),'source-job');
  const target=await f.assets.save(f.binding.key,{kind:'image',name:'target',mime:targetMime},Buffer.from('target'),'target-job');
  f.live.assets.push({type:'asset',assetId:source.id},{type:'asset',assetId:f.audio.id});
  f.media.run=async()=>({assetIds:[target.id]});
  const result=await f.call('media_transform',{operation,inputs:[source.id],...format?{format}:{}});
  assert.equal(result.registeredForDelivery,true);assert.deepEqual(f.live.assets.map((o:any)=>o.assetId),[f.audio.id,target.id]);
  f.store.deliveries.enqueue(f.binding,'request','final-turn',f.live.assets,{});
  assert.deepEqual(f.store.deliveries.deliveries().map(d=>d.output.assetId).sort(),[f.audio.id,target.id].sort());
  assert.equal(f.store.repositories().media.assets.asset(f.binding.key,source.id).id,source.id,'replacing delivery preserves the original asset');
});

test('transform retains both versions only on request, and stages intermediate results without delivery',async t=>{
  const f=await fixture(t),target=await f.assets.save(f.binding.key,{kind:'image',name:'result.gif',mime:'image/gif'},Buffer.from('gif'),'transform-job');
  f.live.assets.push({type:'asset',assetId:f.audio.id});f.media.run=async()=>({assetIds:[target.id]});
  await f.call('media_transform',{operation:'convert_gif',inputs:[f.audio.id],keepInputs:true});
  assert.deepEqual(f.live.assets.map((o:any)=>o.assetId),[f.audio.id,target.id]);
  f.live.assets.splice(1);const staged=await f.call('media_transform',{operation:'convert_gif',inputs:[f.audio.id],deliver:false});
  assert.equal(staged.registeredForDelivery,false);assert.deepEqual(f.live.assets,[{type:'asset',assetId:f.audio.id}]);
  f.media.run=async()=>{throw Error('TRANSFORM_FAILED');};
  await assert.rejects(()=>f.call('media_transform',{operation:'convert_gif',inputs:[f.audio.id]}),/TRANSFORM_FAILED/);
  assert.deepEqual(f.live.assets,[{type:'asset',assetId:f.audio.id}]);
});

test('manually compressed speech replaces automatic audio once and recognizes later path registrations',async t=>{
  const f=await fixture(t);await f.call('bot_voice',{text:'Complete speech'});
  await mkdir(f.live.cwd,{recursive:true});const file=path.join(f.live.cwd,'compressed.mp3');await writeFile(file,'compressed bytes');
  const selected=await f.call('bot_send_file',{path:file});
  assert.notEqual(selected.assetId,f.audio.id);assert.equal(f.live.assets.length,1);assert.equal(f.live.assets[0].assetId,selected.assetId);
  await f.call('bot_send_file',{path:file});assert.equal(f.live.assets.length,1);
  f.store.deliveries.enqueue(f.binding,'request','final-turn',f.live.assets,{});assert.equal(f.store.deliveries.deliveries().length,1);
});

test('explicit file selections preserve requested originals, additional versions, and original-file delivery',async t=>{
  const f=await fixture(t);await f.call('bot_voice',{text:'Complete speech'});
  await f.call('bot_send_file',{assetId:f.audio.id});await mkdir(f.live.cwd,{recursive:true});
  const file=path.join(f.live.cwd,'compressed.mp3');await writeFile(file,'compressed bytes');
  await f.call('bot_send_file',{path:file});assert.equal(f.live.assets.length,2,'explicitly selected original is retained');
  const image=await f.assets.save(f.binding.key,{kind:'image',name:'original.png',mime:'image/png'},Buffer.from('pixels'),'image-job');f.live.assets.push({type:'asset',assetId:image.id});
  await f.call('bot_send_file',{assetId:image.id,asFile:true});
  assert.deepEqual(f.live.assets.filter((o:any)=>o.assetId===image.id),[{type:'asset',assetId:image.id,asFile:true}]);
});

test('voice success reports registration before any durable delivery and send_file reuses its generated asset',async t=>{
  const f=await fixture(t),voice=await f.call('bot_voice',{text:'The complete long reading'});
  assert.equal(voice.registeredForDelivery,true);assert.equal(voice.deliveryState,'registered');assert.equal(voice.platformSent,false);
  assert.equal(f.store.deliveries.deliveries().length,0);assert.equal(f.live.assets.length,1);assert.equal(f.generated(),1);
  const file=await f.call('bot_send_file',{assetId:f.audio.id});assert.deepEqual(file,{queued:true,assetId:f.audio.id,deliveryState:'registered',platformSent:false});
  assert.equal(f.live.assets.length,1);assert.equal(f.generated(),1);assert.equal(f.store.deliveries.deliveries().length,0);
});

for(const state of ['pending','sending','unknown','failed','sent'] as const)test(`send_file reports ${state} without turning an existing claim into a new send`,async t=>{
  const f=await fixture(t),delivery=f.claim(state),result=await f.call('bot_send_file',{assetId:f.audio.id});
  assert.deepEqual(result,{queued:false,reused:true,assetId:f.audio.id,deliveryState:state,platformSent:state==='sent',needsResend:state==='unknown'||state==='failed'});
  assert.equal(f.store.deliveries.deliveries().length,1);assert.equal(f.store.deliveries.deliveries()[0].id,delivery.id);assert.equal(f.store.deliveries.deliveries()[0].state,state);assert.equal(f.live.assets.length,0);assert.equal(f.generated(),0);
});

test('send_file requires a nonempty receipt before treating a sent marker as platform confirmation',async t=>{
  const f=await fixture(t),delivery=f.claim('sent');
  for(const receipt of [undefined,'','   ']){
    f.store.deliveries.deliveryState(delivery,'sent',receipt);
    const result=await f.call('bot_send_file',{assetId:f.audio.id});
    assert.deepEqual(result,{queued:false,reused:true,assetId:f.audio.id,deliveryState:'sent',platformSent:false,needsResend:false});
  }
  assert.equal(f.store.deliveries.deliveries().length,1);assert.equal(f.live.assets.length,0);assert.equal(f.generated(),0);
});

for(const state of ['unknown','failed'] as const)test(`explicit ${state} retry returns pending and preserves the audio without generating again`,async t=>{
  const f=await fixture(t),delivery=f.claim(state),result=await f.call('bot_send_file',{assetId:f.audio.id,resend:true});
  assert.deepEqual(result,{queued:true,reused:true,resend:true,assetId:f.audio.id,deliveryState:'pending',platformSent:false});
  assert.equal(f.store.deliveries.deliveries().length,1);assert.equal(f.store.deliveries.deliveries()[0].id,delivery.id);assert.equal(f.store.deliveries.deliveries()[0].output.assetId,f.audio.id);assert.equal(f.store.deliveries.deliveries()[0].state,'pending');assert.equal(f.generated(),0);
});

test('resending a previously sent asset registers a new intent without reusing its old success claim',async t=>{
  const f=await fixture(t),delivery=f.claim('sent'),result=await f.call('bot_send_file',{assetId:f.audio.id,resend:true});
  assert.deepEqual(result,{queued:true,reused:false,resend:true,newIntent:true,assetId:f.audio.id,deliveryState:'registered',platformSent:false});
  assert.deepEqual(f.live.assets,[{type:'asset',assetId:f.audio.id,resend:true}]);assert.equal(f.store.deliveries.deliveries().length,1);assert.equal(f.generated(),0);
  f.store.deliveries.enqueue(f.binding,'request','resend-turn',f.live.assets,{});const deliveries=f.store.deliveries.deliveries();
  assert.equal(deliveries.length,2);assert.equal(deliveries.find(item=>item.id===delivery.id)?.state,'sent');assert.equal(deliveries.find(item=>item.id!==delivery.id)?.state,'pending');assert.ok(deliveries.every(item=>item.output.assetId===f.audio.id));
});

test('remember resolves a complete quote to the actual message among this turn sources without a model-supplied source ID',async t=>{
  const f=await fixture(t),first={id:'current-first',scope:f.binding.scope,text:'I prefer tea\nI like quiet mornings',attachments:[],reply:{},timestamp:Date.now()},second={...first,id:'current-second',text:'I prefer short replies'};
  f.store.inbox.accept(first);f.store.inbox.accept(second);f.live.snapshot={...f.live.snapshot,sourceIds:[first.id,second.id]};
  assert.deepEqual(Object.keys(f.tools.get('bot_remember').parameters.properties).sort(),['key','quote','value']);
  assert.equal(await f.execute('bot_remember',{key:'morning',value:'quiet mornings',quote:'I like quiet mornings'}),'Saved the preference');
  assert.equal(await f.execute('bot_remember',{key:'reply',value:'short replies',quote:second.text}),'Saved the preference');
  const memories=f.store.memory.memories(f.binding.key);assert.equal(memories.find(item=>item.key==='morning')?.source,first.id);assert.equal(memories.find(item=>item.key==='reply')?.source,second.id);
});

test('remember rejects partial, historical, external and other-user quotes even if their records exist',async t=>{
  const f=await fixture(t),base={scope:f.binding.scope,attachments:[],reply:{},timestamp:Date.now()};
  const current={...base,id:'current',text:'I prefer long replies today'},history={...base,id:'history',text:'I like coffee'},external={...base,id:'external',text:'网页引用：\nI like juice'},quoted={...base,id:'quoted',text:'Read the attached quote',quoted:{text:'I like milk'}},foreign={...base,id:'foreign',scope:{...f.binding.scope,senderId:'other',channelId:'other'},text:'I like water'};
  for(const message of [current,history,external,quoted,foreign])f.store.inbox.accept(message);
  f.live.snapshot={...f.live.snapshot,sourceIds:[current.id,external.id,quoted.id,foreign.id]};
  for(const quote of ['I prefer long replies',history.text,'I like juice',quoted.quoted.text,foreign.text])await assert.rejects(()=>f.execute('bot_remember',{key:'drink',value:'preferred drink',quote}));
  assert.deepEqual(f.store.memory.memories(f.binding.key),[]);
});

test('registered music and RVC tool results retain their behavior without claiming platform delivery',async t=>{
  const f=await fixture(t),music=await f.call('bot_music',{action:'download',song:'Test song',artist:'Test artist'});
  assert.equal(music.status,'succeeded');assert.equal(music.registeredForDelivery,true);assert.equal(music.deliveryState,'registered');assert.equal(music.platformSent,false);
  const prepared=await f.call('bot_sing',{action:'prepare',inputs:[f.audio.id]});assert.equal(prepared.deliveryState,undefined);
  const singing=await f.call('bot_sing',{action:'convert',candidateSet:prepared.candidateSet,candidate:1,sourceType:'vocals'});
  assert.equal(singing.status,'succeeded');assert.equal(singing.deliveryState,'registered');assert.equal(singing.platformSent,false);assert.equal(f.store.deliveries.deliveries().length,0);
});

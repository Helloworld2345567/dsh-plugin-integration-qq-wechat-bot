import {testServiceProfiles} from '../../fixtures/test-service-profiles.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile,readdir} from 'node:fs/promises';
import path from 'node:path';
import {SqlitePersistence} from '../../../src/infrastructure/sqlite/persistence.js';
import {Assets,MediaService} from '../../../src/core/media.js';
import {botSchema,configSchema,type CallerScope} from '../../../src/core/types.js';
import {freezeTurn} from '../../../src/core/policy.js';
import {executeMusicTool} from '../../../src/harness/music-tool.js';
import {executeSingingTool,type SingingContext} from '../../../src/harness/singing-tool.js';
import {musicCandidates,clearMusicState} from '../../../src/core/music-state.js';
import type {MediaWorkerJob} from '../../../src/core/worker-port.js';
import {NativeHarness} from '../../../src/harness/bridge.js';
import {runJsonProcess} from '../../../src/harness/json-process.js';
import {ServiceContractError} from '../../../src/core/service-errors.js';
import {seedAppliedConfig} from '../../fixtures/sqlite-fixtures.js';
import {Context} from '@deepseek-ai/cordis';
import {defineTool,ToolRuntime,type ResolvedToolSet} from '@deepseek-ai/dsh-tools';
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native';
import {ToolCallId} from '@deepseek-ai/dsh-llm';
import {skillToolManifests} from '../../../src/core/skill-operations.js';

const track={source:'MiguMusicClient',id:'song-1',title:'晴天',artist:'周杰伦',format:'mp3',duration:269,size:100,locator:{privateDownloadUrl:'https://provider.invalid/private'}};
async function fixture(t:TestContext){
  await mkdir(path.resolve('.codex'),{recursive:true});const home=await mkdtemp(path.resolve('.codex/music-host-')),store=new SqlitePersistence(home,path.join(home,'personas'));
  t.after(async()=>{store.close();await rm(home,{recursive:true,force:true});});
  const config=configSchema.parse({schemaVersion:4,id:'music',name:'Music',personaPrompt:'Hello',skills:['music-download','singing-conversion'],tools:['bot_music','bot_sing'],media:{music:{enabled:true,profileRef:{serviceId:'music',profileId:'default'}},singing:{enabled:true,profileRef:{serviceId:'rvc',profileId:'default'}}}});seedAppliedConfig(store,config);
  const bot=store.bots.saveBot(botSchema.parse({id:'bot',name:'Bot',channel:'qq',enabled:true,configId:config.id})),scope:CallerScope={botId:'bot',platform:'qq',accountId:'bot',kind:'private',channelId:'alice',senderId:'alice'},binding=store.sessions.binding(scope);
  const assets=new Assets(store.repositories());assets.workspace=async key=>path.join(home,'workspaces',key);
  const live:SingingContext={binding,snapshot:freezeTurn(config,bot,scope,['request'],testServiceProfiles()),assets:[],singing:{attempted:false}};
  const calls:string[]=[],jobs:MediaWorkerJob[]=[];let format='mp3',hook:((job:MediaWorkerJob)=>Promise<void>)|undefined;
  const worker={run:async(job:MediaWorkerJob)=>{calls.push(job.operation);jobs.push(job);await hook?.(job);
    if(job.operation==='music_search')return {music:{candidates:[track,{...track,id:'song-2',title:'晴天（现场）'}],diagnostics:[{source:'MiguMusicClient',status:'success'}]}};
    const name=job.operation==='music_acquire'?`source.${format}`:'result.mp3',file=path.join(job.output,name);await writeFile(file,'audio');
    if(job.operation==='music_acquire'){
      const lyric=path.join(job.output,'song.lrc');await writeFile(lyric,'[00:00]歌词');
      const selected=job.parameters.selection as typeof track|undefined;
      const resultTrack=selected??{...track,title:String(job.parameters.song)};
      return {assets:[{path:file,name,mime:format==='mp3'?'audio/mpeg':'audio/flac',kind:'audio' as const},{path:lyric,name:'song.lrc',mime:'text/plain',kind:'file' as const}],music:{track:{...resultTrack,format}}};
    }
    return {assets:[{path:file,name,mime:'audio/mpeg',kind:'audio' as const}]};
  }};
  const serviceKeys=new Set<string>();
  const serviceRuntime={execute:async(request:any)=>{
    assert.ok(!serviceKeys.has(request.idempotencyKey),'each explicit media call needs its own service idempotency key');serviceKeys.add(request.idempotencyKey);
    request.authorize?.();
    const operation=({'music.search':'music_search','music.acquire':'music_acquire','rvc.convert':'singing_convert'} as const)[request.operation as 'music.search'|'music.acquire'|'rvc.convert'];
    const result=await worker.run({protocol:'dsh.media-worker',protocolVersion:1,id:request.idempotencyKey,scope:request.scopeKey,operation,handler:'skill',inputs:request.resolvedInputs,parameters:request.parameters,output:request.outputDirectory,usagePath:path.join(request.outputDirectory,'usage.json'),deadline:request.deadline,timeoutMs:240000,} as MediaWorkerJob);
    return {outputs:result.assets?.map(file=>({kind:file.kind,path:file.path,relativePath:file.name,mime:file.mime}))??[],observations:{music:result.music}};
  }};
  const media=new MediaService(store.repositories(),assets,undefined,undefined,worker,undefined,undefined,serviceRuntime as any),deps={repos:{bindings:store.sessions,music:store.musicState,singing:store.singingState,personas:store.personas,capabilities:store.capability,assets:store.assets},assets,media,current:()=>config,bot:()=>bot};
  const call=(args:Record<string,unknown>,signal=new AbortController().signal)=>executeMusicTool(live,args,signal,deps);
  const sing=async(args:Record<string,unknown>)=>JSON.parse(await executeSingingTool(live,args,new AbortController().signal,deps));
  return {home,store,assets,config,bot,binding,live,media,deps,call,sing,calls,jobs,setFormat:(value:string)=>{format=value;},setHook:(value:typeof hook)=>{hook=value;}};
}

test('music search exposes scoped choices without provider URLs or identifiers',async t=>{
  const f=await fixture(t),result=JSON.parse(await f.call({action:'search',song:'晴天',artist:'周杰伦'}));
  assert.equal(result.candidates.length,2);assert.equal(result.candidates[0].candidate,1);assert.equal(result.candidates[0].number,undefined);assert.equal(result.candidates[0].artist,'周杰伦');
  assert.doesNotMatch(JSON.stringify(result),/private|locator|song-1/);assert.equal(f.live.assets.length,0);
  assert.ok(musicCandidates({bindings:f.store.sessions,music:f.store.musicState},f.binding)?.candidates[0].locator);
  const replaced=JSON.parse(await f.call({action:'search',song:'晴天'}));assert.notEqual(result.candidateSet,replaced.candidateSet);
  await assert.rejects(f.call({action:'download',candidateSet:result.candidateSet,candidate:1}),/MUSIC_CANDIDATES_STALE/);
  f.store.sessions.reset(f.binding.scope);await assert.rejects(f.call({action:'download',candidateSet:replaced.candidateSet,candidate:1}),/MUSIC_SESSION_CHANGED/);
});

test('music download accepts the selector returned by search without renaming its field',async t=>{
  const f=await fixture(t),search=JSON.parse(await f.call({action:'search',song:'晴天'}));
  const {candidate}=search.candidates[1];
  const result=JSON.parse(await f.call({action:'download',candidateSet:search.candidateSet,candidate,number:1}));
  assert.equal(result.status,'succeeded');
  assert.equal((f.jobs.find(job=>job.operation==='music_acquire')!.parameters.selection as any).id,'song-2');
  assert.deepEqual(f.calls,['music_search','music_acquire']);assert.equal(f.live.assets.length,1);
});
test('native tool execution accepts a historical number selector and reuses canonical download retries',async t=>{
  const f=await fixture(t),ctx=new Context();t.after(()=>ctx.fiber.dispose());
  ctx.provide('systemPrompt',{tools:()=>()=>{}});new ToolRuntime(ctx);await ctx.plugin(NativeToolExecutor);
  const manifest=skillToolManifests.find(item=>item.tool.name==='bot_music')!;
  assert.equal(manifest.tool.parameters.number,undefined);
  ctx.tools.register(defineTool({...manifest.tool,output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},execute:async args=>f.call(args)}));
  let sequence=0;
  const call=async(args:Record<string,unknown>)=>{
    const callId=ToolCallId(`music-selector-${++sequence}`);
    // Direct execution predates step-time activation; admit every visible definition.
    const toolSet:ResolvedToolSet={dispose:()=>{},view:scope=>new Map(ctx.tools.definitions(scope).map(definition=>[definition.name,definition]))};
    const batch=await ctx.tools.execute({calls:[{type:'tool-call',id:callId,name:'bot_music',arguments:JSON.stringify(args)}],signal:new AbortController().signal,toolSet});
    const settled=batch.results.find(result=>result.callId===callId)?.result;assert.ok(settled,'the music tool batch must settle its call');
    assert.equal(settled.isError,false,JSON.stringify(settled));return JSON.parse(settled.value as string);
  };
  const search=await call({action:'search',song:'晴天'}),candidate=search.candidates[1].candidate;
  const result=await call({action:'download',candidateSet:search.candidateSet,number:candidate});
  assert.equal(result.status,'succeeded');
  assert.equal((f.jobs.find(job=>job.operation==='music_acquire')!.parameters.selection as any).id,'song-2');
  for(const selector of [{candidate},{number:candidate}]){
    const retry=await call({action:'download',candidateSet:search.candidateSet,...selector});
    assert.equal(retry.reused,true);assert.deepEqual(retry.files,result.files);
  }
  assert.deepEqual(f.calls,['music_search','music_acquire']);assert.equal(f.live.assets.length,1);
});
test('invalid music choices explain the current candidate range before downloading',async t=>{
  const f=await fixture(t),search=JSON.parse(await f.call({action:'search',song:'晴天'}));
  for(const selector of [{},{candidate:0,number:1},{number:3},{number:1.5},{number:'1'}]){
    await assert.rejects(f.call({action:'download',candidateSet:search.candidateSet,...selector}),/^Error: MUSIC_CANDIDATE_INVALID:.*candidates\[\]\.candidate.*positive integer.*1-2/);
  }
  assert.deepEqual(f.calls,['music_search']);assert.equal(f.live.assets.length,0);
});
test('small native MP3 is downloaded once and directly registered without another asset or encoding',async t=>{
  const f=await fixture(t),args={action:'download',song:'晴天',artist:'周杰伦'};
  const first=JSON.parse(await f.call(args));assert.equal(first.track.title,'晴天');assert.deepEqual(first.files,['source.mp3']);assert.equal(f.live.assets.length,1);
  const source=f.store.musicState.acquisition(f.binding.key);assert.deepEqual(source!.deliveryAssetIds,[source!.sourceAssetId]);
  const again=JSON.parse(await f.call({...args,includeLyrics:true}));assert.equal(again.reused,true);assert.equal(f.live.assets.length,1,'tool arguments cannot override the frozen includeLyrics=false preference');assert.deepEqual(f.calls,['music_acquire']);
  assert.equal(f.store.jobs.jobs().length,1);assert.equal((f.store.capability.statuses().find((row:any)=>row.role==='music') as any)?.status,'PASS');
  assert.doesNotMatch(JSON.stringify(again),/assetId|locator|provider.invalid|sourceAsset/);
});
test('non-MP3 is acquired once and encoded once, with frozen lyrics disabled',async t=>{
  const f=await fixture(t);f.setFormat('flac');const args={action:'download',song:'晴天'};
  const response=JSON.parse(await f.call(args));await f.call(args);assert.deepEqual(f.calls,['music_acquire','music_delivery']);assert.equal(f.live.assets.length,1);
  assert.equal(response.track.format,'flac');assert.equal(response.delivery.format,'mp3');assert.equal(response.delivery.transcoded,true);
  assert.deepEqual(f.jobs[1].inputs.map(file=>file.name),['source.flac']);
});
test('failed acquisition and delivery can be retried in the same request',async t=>{
  const f=await fixture(t);f.setHook(async()=>{throw Error('private-path-secret');});
  await assert.rejects(f.call({action:'download',song:'晴天'}),/^Error: MUSIC_OPERATION_FAILED$/);await assert.rejects(f.call({action:'download',song:'晴天'}),/MUSIC_OPERATION_FAILED/);assert.deepEqual(f.calls,['music_acquire','music_acquire']);
  f.live.snapshot=freezeTurn(f.config,f.bot,f.binding.scope,['new-request'],testServiceProfiles());f.setFormat('flac');f.setHook(async job=>{if(job.operation==='music_delivery')throw Error('bad encode');});
  await assert.rejects(f.call({action:'download',song:'晴天'}),/MUSIC_OPERATION_FAILED/);await assert.rejects(f.call({action:'download',song:'晴天'}),/MUSIC_OPERATION_FAILED/);
  assert.deepEqual(f.calls,['music_acquire','music_acquire','music_acquire','music_delivery','music_delivery']);assert.equal(f.live.assets.length,0);
});

test('download and named singing preserve safe music provider codes from service errors',async t=>{
  for(const action of ['download','sing'])await t.test(action,async t=>{
    const f=await fixture(t);f.setHook(async()=>{throw new ServiceContractError({category:'PROVIDER_ERROR',providerCode:'MUSIC_NO_RESULTS',safeDiagnostic:'Private provider detail',retryable:false,blocksService:false},Error('https://provider.invalid/private token=secret'));});
    const call=()=>action==='download'?f.call({action,song:'晴天'}):executeSingingTool(f.live,{action,song:'晴天'},new AbortController().signal,f.deps);
    await assert.rejects(call(),/^Error: MUSIC_NO_RESULTS$/);await assert.rejects(call(),/^Error: MUSIC_NO_RESULTS$/);
    assert.equal(f.store.musicState.acquisition(f.binding.key)?.code,'MUSIC_NO_RESULTS');assert.deepEqual(f.calls,['music_acquire','music_acquire']);assert.equal(f.live.assets.length,0);
  });
});

test('service diagnostics and non-music provider codes remain private',async t=>{
  for(const providerCode of [undefined,'PROVIDER_CONNECT_FAILED','MUSIC_TIMEOUT:private-token'])await t.test(providerCode??'no provider code',async t=>{
    const f=await fixture(t);f.setHook(async()=>{throw new ServiceContractError({category:'PROVIDER_ERROR',providerCode,safeDiagnostic:'MUSIC_PRIVATE_DIAGNOSTIC',retryable:false,blocksService:false},Error('https://provider.invalid/private token=secret'));});
    await assert.rejects(f.call({action:'download',song:'晴天'}),/^Error: MUSIC_OPERATION_FAILED$/);
    assert.equal(f.store.musicState.acquisition(f.binding.key)?.code,'MUSIC_OPERATION_FAILED');
  });
});
test('revocation or session reset after worker execution prevents assets and delivery',async t=>{
  const f=await fixture(t);f.setHook(async()=>{f.deps.current=()=>({...f.config,media:{...f.config.media,music:{enabled:false,includeLyrics:false}}});});
  await assert.rejects(f.call({action:'download',song:'晴天'}),/MUSIC_DISABLED/);assert.equal(f.store.assets.allAssets().length,0);assert.equal(f.live.assets.length,0);
  f.deps.current=()=>f.config;f.live.snapshot=freezeTurn(f.config,f.bot,f.binding.scope,['request-2'],testServiceProfiles());f.setHook(async()=>{f.store.sessions.reset(f.binding.scope);});
  await assert.rejects(f.call({action:'download',song:'晴天'}),/MUSIC_SESSION_CHANGED/);assert.equal(f.store.assets.allAssets().length,0);
});
test('an explicit new request retries failed encoding using the already acquired source',async t=>{
  const f=await fixture(t);f.setFormat('flac');f.setHook(async job=>{if(job.operation==='music_delivery')throw Error('temporary encode failure');});
  await assert.rejects(f.call({action:'download',song:'晴天'}),/MUSIC_OPERATION_FAILED/);
  f.live.snapshot=freezeTurn(f.config,f.bot,f.binding.scope,['explicit-retry'],testServiceProfiles());f.setHook(undefined);
  const result=JSON.parse(await f.call({action:'download',song:'晴天'}));assert.equal(result.status,'succeeded');
  assert.deepEqual(f.calls,['music_acquire','music_delivery','music_delivery']);assert.equal(f.live.assets.length,1);
});
test('asset ownership is rechecked after asynchronous writes and generation changes',async t=>{
  const f=await fixture(t);let calls=0;const original=f.assets.workspace.bind(f.assets);
  f.assets.workspace=async scope=>{if(++calls===2)f.store.sessions.reset(f.binding.scope);return original(scope);};
  await assert.rejects(f.call({action:'download',song:'晴天'}),/MUSIC_SESSION_CHANGED/);assert.equal(f.store.assets.allAssets().length,0);assert.equal(f.live.assets.length,0);
});
test('a new request can retry failed acquisition, while a successful current-session source is reused',async t=>{
  const f=await fixture(t);await f.call({action:'download',song:'晴天'});f.live.snapshot=freezeTurn(f.config,f.bot,f.binding.scope,['request-2'],testServiceProfiles());await f.call({action:'download',song:'晴天'});assert.deepEqual(f.calls,['music_acquire']);
  clearMusicState(f.store.musicState,f.binding.key);assert.equal(f.store.musicState.acquisition(f.binding.key),null);
});
test('named singing reuses the downloaded original and never makes a delivery MP3 before RVC',async t=>{
  const f=await fixture(t);f.setFormat('flac');await f.call({action:'download',song:'晴天'});const acquired=f.store.musicState.acquisition(f.binding.key);assert.ok(acquired?.sourceAssetId);
  f.live.snapshot=freezeTurn(f.config,f.bot,f.binding.scope,['sing-request'],testServiceProfiles());f.live.assets=[];
  const args={action:'sing',song:'晴天'};const result=await f.sing(args);
  assert.equal(result.track.title,'晴天');assert.deepEqual(f.calls,['music_acquire','music_delivery','singing_convert']);assert.equal(f.live.assets.length,1);
  assert.equal(f.jobs[2].inputs[0].path,f.store.assets.asset(f.binding.key,acquired.sourceAssetId).path);assert.deepEqual(f.jobs[2].parameters,{sourceType:'mixed',format:'mp3'});
  assert.equal((await f.sing(args)).status,'already_registered');
  assert.equal(f.calls.filter(value=>value==='singing_convert').length,1);
});
test('legacy singing selectors reuse the selected cover without sending the original',async t=>{
  const f=await fixture(t),prepared=JSON.parse(await f.call({action:'search',song:'晴天'}));
  const candidate=prepared.candidates[1].candidate,args={action:'sing',candidateSet:prepared.candidateSet};
  const result=await f.sing({...args,number:candidate});
  for(const selector of [{candidate,number:1},{number:candidate}]){
    const retry=await f.sing({...args,...selector});
    assert.equal(retry.status,'already_registered');assert.deepEqual(retry.files,result.files);assert.deepEqual(retry.track,result.track);
  }
  const source=f.store.musicState.acquisition(f.binding.key)!.sourceAssetId!;
  const attachment=await f.sing({action:'prepare',inputs:[source]});
  const converted=await f.sing({action:'convert',candidateSet:attachment.candidateSet,candidate:1,sourceType:'mixed'});
  assert.equal(converted.status,'already_registered');assert.deepEqual(converted.track,result.track);
  assert.equal((f.jobs.find(job=>job.operation==='music_acquire')!.parameters.selection as any).id,'song-2');
  assert.deepEqual(f.calls,['music_search','music_acquire','singing_convert']);assert.equal(f.live.assets.length,1);
});
test('a single song request delivers the selected cover even if the model calls sing with more titles',async t=>{
  const f=await fixture(t);
  const first=await f.sing({action:'sing',song:'宝贝'});
  assert.equal(first.track.title,'宝贝');assert.equal(first.status,'succeeded');
  for(const song of ['晴天','稻香','小幸运','勇气']){
    const extra=await f.sing({action:'sing',song});
    assert.equal(extra.status,'already_registered');assert.deepEqual(extra.track,first.track);
  }
  const coverId=f.store.singingState.attempt(f.binding.key)!.assetIds![0];
  f.store.deliveries.enqueue(f.binding,'request','turn',f.live.assets,{});
  assert.deepEqual(f.store.deliveries.deliveries().map(item=>item.output.assetId),[coverId]);
  assert.deepEqual(f.calls,['music_acquire','singing_convert']);

  f.live.snapshot=freezeTurn(f.config,f.bot,f.binding.scope,['next-request'],testServiceProfiles());
  f.live.singing={attempted:false};f.live.assets=[];
  const next=await f.sing({action:'sing',song:'晴天'});
  assert.equal(next.status,'succeeded');assert.equal(next.track.title,'晴天');
  assert.equal(f.live.assets.length,1);assert.notEqual(f.live.assets[0].assetId,coverId);
});
test('parallel song requests reserve the single cover before catalog acquisition finishes',async t=>{
  const f=await fixture(t);
  let started!:()=>void,release!:()=>void;
  const entered=new Promise<void>(resolve=>{started=resolve;});
  const pending=new Promise<void>(resolve=>{release=resolve;});
  f.setHook(async job=>{if(job.operation==='music_acquire'&&job.parameters.song==='宝贝'){started();await pending;}});
  const first=f.sing({action:'sing',song:'宝贝'});
  try{
    await entered;
    const extra=await f.sing({action:'sing',song:'晴天'});
    assert.equal(extra.status,'in_progress');assert.deepEqual(f.calls,['music_acquire']);
  }finally{release();await first;}
  assert.deepEqual(f.calls,['music_acquire','singing_convert']);assert.equal(f.live.assets.length,1);
});
test('an attachment cover blocks an unrequested catalog song and preserves other registered files',async t=>{
  const f=await fixture(t),input=await f.assets.save(f.binding.key,{kind:'audio',name:'vocals.wav',mime:'audio/wav'},Buffer.from('source'));
  const unrelated=await f.assets.save(f.binding.key,{kind:'audio',name:'greeting.mp3',mime:'audio/mpeg'},Buffer.from('greeting'));
  f.live.assets.push({type:'asset',assetId:unrelated.id});
  const prepared=await f.sing({action:'prepare',inputs:[input.id]});
  const converted=await f.sing({action:'convert',candidateSet:prepared.candidateSet,candidate:1,sourceType:'vocals'});
  const registered=[...f.live.assets];
  assert.equal(registered.length,2);assert.equal(registered[0].assetId,unrelated.id);
  const skipped=await f.sing({action:'sing',song:'晴天'});
  assert.equal(skipped.status,'already_registered');assert.deepEqual(skipped.files,converted.files);
  assert.equal(skipped.track,undefined);assert.deepEqual(f.live.assets,registered);assert.deepEqual(f.calls,['singing_convert']);
  const appended=await f.sing({action:'sing',song:'晴天',append:true});
  assert.equal(appended.status,'succeeded');assert.equal(appended.track.title,'晴天');
  assert.deepEqual(f.calls,['singing_convert','music_acquire','singing_convert']);
  assert.equal(f.live.assets.length,3);assert.deepEqual(f.live.assets.slice(0,2),registered);
});
test('music cannot bypass the dedicated tool through bot_media',async()=>{
  for(const operation of ['music_search','music_acquire','music_delivery'])await assert.rejects((NativeHarness.prototype as any).mediaTool.call({},{} as any,undefined,operation,[],{},new AbortController().signal),/MUSIC_USE_BOT_MUSIC/);
});
test('JSON process drains diagnostics, handles UTF-8 and is cancellable',async t=>{
  const directory=await mkdtemp(path.resolve('.codex/music-process-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const response=await runJsonProcess(process.execPath,['-e',`process.stdin.resume();process.stdin.on('end',()=>{process.stderr.write('diagnostics');process.stdout.write(JSON.stringify({title:'晴天'}));});`],{}, {cwd:directory,signal:new AbortController().signal});assert.equal(response.title,'晴天');
  const controller=new AbortController(),pending=runJsonProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{}, {cwd:directory,signal:controller.signal});setTimeout(()=>controller.abort(),100);
  await assert.rejects(pending,/MEDIA_CANCELLED_OR_TIMEOUT/);assert.deepEqual(await readdir(directory),[]);
});
test('JSON process cancellation terminates descendants before job cleanup',async t=>{
  const directory=await mkdtemp(path.resolve('.codex/music-tree-'));t.after(()=>rm(directory,{recursive:true,force:true}));const marker=path.join(directory,'late.txt'),ready=path.join(directory,'ready.txt');
  const child=`setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'late'),1000);`;
  const parent=`require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000);`;
  const controller=new AbortController(),pending=runJsonProcess(process.execPath,['-e',parent],{}, {cwd:directory,signal:controller.signal});
  for(let count=0;count<50;count++){if((await readdir(directory)).includes('ready.txt'))break;await new Promise(done=>setTimeout(done,20));}
  assert.ok((await readdir(directory)).includes('ready.txt'));controller.abort();await assert.rejects(pending,/MEDIA_CANCELLED_OR_TIMEOUT/);
  await new Promise(done=>setTimeout(done,1100));assert.equal((await readdir(directory)).includes('late.txt'),false);
});

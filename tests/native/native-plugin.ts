// Test-only bundle: real Harness loop and persistence, deterministic local model, no provider calls.
import assert from 'node:assert/strict';
import {writeFile,mkdir,realpath,readdir,readFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import z from '@deepseek-ai/schemastery';
import {credentialRef} from '@deepseek-ai/dsh-credentials';
import {Context} from '@deepseek-ai/cordis';
import {LlmAdapter,ReasoningEffortId,ToolCallId,MessageId,createUserMessage,resolveRetryPolicy,type GenerateOptions,type StreamChunk} from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-time-context';
import {PiAiAdapter,type ResolvedPiAiProviderProfile} from '@deepseek-ai/dsh-llm-pi-ai';
import {fauxProvider,fauxAssistantMessage,InMemoryCredentialStore} from '@earendil-works/pi-ai';
import type {} from '../../src/index.js';
import type {Agent} from '@deepseek-ai/dsh-agent';
import type {ResolvedToolSet} from '@deepseek-ai/dsh-tools';
import type {NativeHarness} from '../../src/harness/bridge.js';
import {scopeKey} from '../../src/core/identity.js';
import {sessionWorkingDirectory} from '../../src/core/workspaces.js';
import {visibleTool} from '../../src/harness/tool-disclosure.js';
import {freezeTurn} from '../../src/core/policy.js';
import {imageServiceSettingsSchema} from '../../src/core/image-service-config.js';
import {botSchema,type BotSettings,type InboundMessage} from '../../src/core/types.js';
import type {SessionActionRecord} from '../../src/core/session-actions.js';
export const inject=['botIntegration','llm','settings','credentials','sessionQuery','agents','agentPresets','tools','skills','systemPrompt','attachments','permissionPresets','sessions','sessionPersistence','storageDomain','workingDirectory','sessionController','subagents'];
export const name='bot-native-fixture';
export const Config=z.object({baseURL:z.string().default('https://fixture.invalid/v1').volatile(),apiKeyEnv:z.string().default('BOT_TEST_ANALYSIS_KEY').volatile(),api:z.string().default('openai-completions').volatile()});
export async function apply(ctx:Context){
  const runtime=ctx.botIntegration;const repos=runtime.repos;const bridge=runtime.harness as NativeHarness;
  // Direct aliases keep the native fixture on the same narrow ports as production.
  const home=repos.storage.home,personas=repos.personas,sessions=repos.sessions,bots=repos.bots,inbox=repos.inbox,
    memory=repos.memory,deliveries=repos.deliveries,assets=repos.media.assets,actions=repos.telemetry.actions,
    failures=repos.telemetry.failures,statsSessions=repos.statsSessions,historyLocations=repos.historyLocations;
  const updateSettings=(patch:Partial<BotSettings>)=>{const bot=bots.bot('fixture');return runtime.saveBot({...bot,settings:{...bot.settings!,...patch}});};
  const progressRequests:GenerateOptions[]=[];let progressFails=false;
  const requests:GenerateOptions[]=[];let phase=0;let compactions=0;let finalText="FINAL_ONLY";let mediaCall:{name:string;args:Record<string,unknown>}|undefined;let beforeTool:(()=>Promise<void>)|undefined;let beforeFinal:((options:GenerateOptions)=>void|Promise<void>)|undefined;
  const pendingLoads=new Map<string,string>();
  let readExcerpt:((options:GenerateOptions)=>Record<string,unknown>)|undefined;
  const requestTools=(options:GenerateOptions)=>(options.tools??[]).map(tool=>tool.name).sort();
  const requestText=(options:GenerateOptions)=>[options.system??'',...options.messages.flatMap(message=>message.content.filter(block=>block.type==='text').map(block=>block.text))].join('\n');
  class Fixture extends LlmAdapter{
    providerInfo(provider:string){return{id:provider,name:'Local deterministic fixture'};}
    async listModels(provider:string){return ['first','second'].map(id=>({provider,id,name:id,inputModalities:['text','image'] as const}));}
    async resolveModel(provider:string,id:string){return{provider,id,name:id,inputModalities:['text','image'] as const,context:{contextWindow:24000}};}
    async *stream(options:GenerateOptions):AsyncIterable<StreamChunk>{
      if(options.purpose){if(options.purpose==='compaction'){compactions++;yield*text('会话摘要：用户说我喜欢绿茶。之前的合成测试材料已压缩；保持当前人格并继续任务。');}else yield*text('fixture title');return;}
      if(options.system?.startsWith('Write a task progress reminder for the current persona,')){progressRequests.push(options);if(progressFails){yield{type:'block-start',index:0,blockType:'text'};yield{type:'block-end',index:0,block:{type:'text',text:'不完整的提示'}};throw Error('fixture progress failure');}yield*text('这一步还在处理喵，暂时没有最终结果。');return;}
      requests.push(options);
      const session=String(options.sessionId),expected=pendingLoads.get(session);
      if(expected){assert.ok(requestTools(options).includes(expected),`loading ${expected} must expose its schema on the next native step`);pendingLoads.delete(session);}
      if(readExcerpt&&!mediaCall){
        const consume=readExcerpt;readExcerpt=undefined;
        mediaCall={name:'bot_read_more',args:consume(options)};
      }
      const needed=mediaCall?.name??(phase===0?'bot_remember':undefined);
      if(needed&&!requestTools(options).includes(needed)){
        assert.ok(requestTools(options).includes('bot_tools'),'the loader must remain visible');pendingLoads.set(session,needed);
        yield*call('bot_tools',{names:[needed]},'load-'+requests.length);return;
      }
      if(mediaCall){const tool=mediaCall;mediaCall=undefined;const update=beforeTool;beforeTool=undefined;await update?.();yield*call(tool.name,tool.args,'media-'+requests.length);return;}
      if(phase++===0){
        // Change the binding after discovery. The execution and continuation keep the original model/persona.
        const bot=bots.bot('fixture');runtime.saveBot({...bot,configId:'sakura',settings:{...bot.settings!,model:{provider:'bot-fixture',model:'second'}}});
        await writeFile(path.join(personas.personaDirectory('sakura'),'persona.md'),'PERSONA_B_FILE');
        await runtime.applyPersonaFiles('sakura');
        yield*call('bot_remember',{key:'drink',value:'绿茶',quote:'我喜欢绿茶'},'remember-1');return;
      }
      const checkFinal=beforeFinal;beforeFinal=undefined;await checkFinal?.(options);
      yield*text(finalText);finalText='FINAL_ONLY';
    }
  }
  function*call(name:string,args:Record<string,unknown>,id:string):Generator<StreamChunk>{yield{type:'block-start',index:0,blockType:'tool-call'};yield{type:'block-end',index:0,block:{type:'tool-call',id:ToolCallId(id),name,arguments:JSON.stringify(args)}};yield{type:'finish',reason:{kind:'tool-calls'}};}
  function*text(value:string):Generator<StreamChunk>{yield{type:'block-start',index:0,blockType:'reasoning'};yield{type:'block-end',index:0,block:{type:'reasoning',text:'PRIVATE_REASONING'}};yield{type:'block-start',index:1,blockType:'text'};yield{type:'block-end',index:1,block:{type:'text',text:value}};yield{type:'usage',usage:{inputTokens:20,outputTokens:8,cacheReadTokens:3,cacheWriteTokens:2,reasoningTokens:2,totalTokens:33}};yield{type:'finish',reason:{kind:'stop'}};}
  ctx.llm.registerAdapter(['bot-fixture'],new Fixture());
  ctx.llm.registerConfigurableProviders([{provider:'bot-fixture',displayName:'Fixture',settingsNs:'bot-native-fixture',settingsPath:[]}]);
  const inHistoryRequests:GenerateOptions[]=[];
  class InHistoryFixture extends LlmAdapter{
    providerInfo(provider:string){return{id:provider,name:'Local in-history fixture'};}
    async listModels(provider:string){return[{provider,id:'first',name:'first'}];}
    async resolveModel(provider:string,id:string){return{provider,id,name:id,context:{contextWindow:24000},systemPromptUpdate:'in-history' as const,toolUpdate:'in-history' as const,
      reasoning:{efforts:[{id:ReasoningEffortId('low'),name:'Low'},{id:ReasoningEffortId('high'),name:'High'}],defaultEffort:ReasoningEffortId('high')}};}
    async *stream(options:GenerateOptions):AsyncIterable<StreamChunk>{
      if(options.purpose){yield*text('in-history fixture');return;}
      inHistoryRequests.push(options);
      if(inHistoryRequests.length===1){yield*call('bot_tools',{names:['bot_remember','image_generation']},'history-load');return;}
      yield*text('HISTORY_FIXTURE_DONE');
    }
  }
  ctx.llm.registerAdapter(['bot-fixture-history'],new InHistoryFixture());
  const routeRequests=new Map<string,GenerateOptions[]>();
  class DeclarationFixture extends LlmAdapter{
    providerInfo(provider:string){return{id:provider,name:'Local declaration fixture'};}
    async listModels(provider:string){return[{provider,id:'first',name:'first'}];}
    async resolveModel(provider:string,id:string){
      return{provider,id,name:id,context:{contextWindow:24000},...provider==='fixture-additive'?{toolUpdate:'addition-only' as const}:{}};
    }
    async *stream(options:GenerateOptions):AsyncIterable<StreamChunk>{
      if(options.purpose){yield*text('fixture');return;}
      const series=routeRequests.get(options.provider)!;
      series.push(options);
      if(series.length===1){yield*call('bot_tools',{names:['bot_remember','bot_forget_memory']},'load-batch');return;}
      yield*text('OK');
    }
  }
  ctx.llm.registerAdapter(['fixture-additive','fixture-immediate'],new DeclarationFixture());
  let costSummaries=0;
  const costRequests:GenerateOptions[]=[];
  class CostFixture extends InHistoryFixture {
    override async resolveModel(provider:string,id:string){return {...await super.resolveModel(provider,id),context:{contextWindow:160000}};}
    override async *stream(options:GenerateOptions):AsyncIterable<StreamChunk>{
      if(options.purpose){
        if(options.purpose==='compaction')costSummaries++;
        yield*text('SYNTHETIC_CHECKPOINT');return;
      }
      costRequests.push(options);
      for(const chunk of text('COST_FIXTURE_DONE')){
        if(chunk.type==='usage')yield {type:'usage',usage:{inputTokens:60000,outputTokens:8,totalTokens:60008}};
        else yield chunk;
      }
    }
  }
  ctx.llm.registerAdapter(['bot-fixture-cost'],new CostFixture());
  interface StagedStep {text?:string;tool?:{name:string;args:Record<string,unknown>}}
  const stagedCases=new Map<string,{steps:StagedStep[];failAttempt?:boolean;calls:number}>();
  const stagedRequests:GenerateOptions[]=[];
  class StagedFixture extends LlmAdapter{
    providerInfo(provider:string){return{id:provider,name:'Local staged-output fixture'};}
    async listModels(provider:string){return ['first','second'].map(id=>({provider,id,name:id}));}
    async resolveModel(provider:string,id:string){return{provider,id,name:id,context:{contextWindow:24000}};}
    async *stream(options:GenerateOptions):AsyncIterable<StreamChunk>{
      if(options.purpose){yield*text('staged fixture');return;}
      stagedRequests.push(options);
      const script=stagedCases.get(String(options.sessionId));assert.ok(script,'a staged native request must have an explicit fixture script');script.calls++;
      const step:StagedStep|undefined=script.failAttempt?{text:'FAILED_ATTEMPT_BODY'}:script.steps.shift();assert.ok(step,'the staged model must not continue beyond its expected final reply');
      yield{type:'block-start',index:0,blockType:'reasoning'};yield{type:'block-end',index:0,block:{type:'reasoning',text:'STAGED_PRIVATE_REASONING'}};
      if(step.text){yield{type:'block-start',index:1,blockType:'text'};yield{type:'block-end',index:1,block:{type:'text',text:step.text}};}
      if(script.failAttempt)throw Error('STAGED_STREAM_FAILED');
      if(step.tool){assert.ok(requestTools(options).includes(step.tool.name),`staged tool ${step.tool.name} must be disclosed before calling it`);yield{type:'block-start',index:2,blockType:'tool-call'};yield{type:'block-end',index:2,block:{type:'tool-call',id:ToolCallId(`staged-${options.sessionId}-${script.calls}`),name:step.tool.name,arguments:JSON.stringify(step.tool.args)}};}
      yield{type:'finish',reason:{kind:step.tool?'tool-calls':'stop'}};
    }
  }
  ctx.llm.registerAdapter(['bot-fixture-staged'],new StagedFixture());
  // Start after composition; errors are durable evidence for the parent test runner.
  const resultPath=process.env.NATIVE_TEST_RESULT!;
  const test=async()=>{
    const shell=process.platform==='win32'?'pwsh':'bash';
    const shellLabel=shell==='pwsh'?'PowerShell':'Bash';
    const shellLiteral=(value:string)=>`'${value.replaceAll("'",shell==='pwsh'?"''":"'\\''")}'`;
    const shellOutput=(value:string)=>`${shell==='pwsh'?'Write-Output':"printf '%s\\n'"} ${shellLiteral(value)}`;
    const languageForm=()=>{const form=ctx.settings.describe().find(form=>form.ns==='bot-integration');assert.ok(form,'the bot language setting must be exposed by the real host');return form;};
    assert.equal(runtime.systemLocale(),'zh');assert.equal((languageForm().value as {messageLocale:string}).messageLocale,'zh');
    const originalLanguageRevision=languageForm().revision;
    await ctx.settings.update('bot-integration',{messageLocale:'en'},originalLanguageRevision);
    assert.equal(ctx.botIntegration,runtime,'live language changes must not remount the bot plugin');
    assert.equal(runtime.systemLocale(),'en');assert.equal(bridge.systemLocale(),'en');
    assert.equal((languageForm().value as {messageLocale:string}).messageLocale,'en');
    assert.match(await readFile(ctx.settings.documentPath,'utf8'),/messageLocale:\s*en\b/,'the global language must persist in the active profile');
    await assert.rejects(ctx.settings.update('bot-integration',{messageLocale:'zh'},originalLanguageRevision));
    assert.equal(runtime.systemLocale(),'en','a stale editor cannot overwrite the saved language');
    await ctx.settings.update('bot-integration',{messageLocale:'zh'},languageForm().revision);
    assert.equal(ctx.botIntegration,runtime);assert.equal(runtime.systemLocale(),'zh');
    assert.equal(runtime.serviceRunning(),false,'the existing profile can load the bot panel with its service stopped');
    await runtime.startService();
    assert.equal(runtime.serviceRunning(),true,'the native host can explicitly start the bot service');
    const initial=personas.config('default');await runtime.saveConfig({...initial,model:{provider:'bot-fixture',model:'first'},allowHostTools:true,personaPrompt:'PERSONA_A'},initial.revision);
    const sakura=personas.config('sakura');await runtime.saveConfig({...sakura,model:{provider:'bot-fixture',model:'second'},allowHostTools:true,personaPrompt:'PERSONA_B'},sakura.revision);
    bots.saveBot(botSchema.parse({id:'fixture',name:'Fixture',channel:'qq',accountId:'fixture',enabled:true}));
    const scope={botId:'fixture',accountId:'fixture',platform:'qq' as const,kind:'private' as const,channelId:'alice',senderId:'alice'};
    const binding=sessions.binding(scope);const msg=(id:string,text:string):InboundMessage=>({id,text,scope,attachments:[],reply:{target:scope.channelId,kind:scope.kind,msgId:id},timestamp:Date.now()});
    const toolJson=(result:any)=>{assert.equal(result.isError,false,JSON.stringify(result));return JSON.parse(result.content.filter((block:any)=>block.type==='text').map((block:any)=>block.text).join(''));};
    const noHostPaths=(value:unknown)=>{const json=JSON.stringify(value);assert.doesNotMatch(json,/"(?:path|resourceBase|candidateRoot|directory|workingDirectory)"/);assert.ok(!json.includes(JSON.stringify(home).slice(1,-1)),'catalog must not expose the host data directory');};
    // Port the pre-0.2.2 single-call convenience onto the batch executor while
    // keeping the settled per-call result the tests assert on. Direct callers
    // predate step-time activation, so admit every visible registration; guards
    // and restrictions still decide whether the call may run.
    const execTool=async(toolsCtx:Context,input:{name:string;arguments:unknown;callId:ToolCallId;agent?:Agent;signal:AbortSignal})=>{
      const toolSet:ResolvedToolSet={dispose:()=>{},view:scope=>new Map(toolsCtx.tools.definitions(scope).map(definition=>[definition.name,definition]))};
      const batch=await toolsCtx.tools.execute({calls:[{type:'tool-call',id:input.callId,name:input.name,arguments:JSON.stringify(input.arguments)}],signal:input.signal,agent:input.agent,toolSet});
      const settled=batch.results.find(result=>result.callId===input.callId);assert.ok(settled,`tool batch must settle ${input.callId}`);return settled.result;
    };
    inbox.accept(msg('first','我喜欢绿茶'));
    let firstChunkAt:number|undefined;
    beforeFinal=()=>{
      firstChunkAt=repos.telemetry.metrics.findTurnMetric(`inbox:${binding.key}:first`)?.modelFirstChunkAt;
      assert.ok(firstChunkAt,'the first native stream chunk must be recorded before the final model step');
      assert.equal(repos.telemetry.metrics.findTurnMetric(`inbox:${binding.key}:first`)?.modelFirstTextAt,undefined,'tool-only model steps have no visible assistant body');
    };
    const stages:string[]=[];let ends=0;
    const first=await bridge.run(binding,[msg('first','我喜欢绿茶')],AbortSignal.timeout(30000),{onProgress:stage=>stages.push(stage),onEnd:()=>ends++});
    const firstAssistant=bridge.live.get(binding.sessionId)!.agent.session.snapshotEvents().find(event=>event.type==='assistant/message');
    const firstFrame=firstAssistant?.data.stream?.find(item=>item.type==='chunk'&&item.chunk.type==='block-start');
    assert.ok(firstFrame&&firstFrame.type==='chunk');assert.equal(firstChunkAt,firstFrame.time);
    assert.equal(repos.telemetry.metrics.findTurnMetric(`inbox:${binding.key}:first`)?.modelFirstChunkAt,firstChunkAt);
    const firstBody=bridge.live.get(binding.sessionId)!.agent.session.snapshotEvents().find(e=>e.type==='assistant/message'&&e.data.message.content.some(b=>b.type==='text'&&b.text.trim()));
    assert.ok(firstBody);assert.equal(repos.telemetry.metrics.findTurnMetric(`inbox:${binding.key}:first`)?.modelFirstTextAt,firstBody.time);
    assert.ok(stages.includes('tool'));assert.ok(stages.includes('model'));assert.equal(ends,1);
    assert.deepEqual(first.outputs,[{type:'text',text:'FINAL_ONLY'}]);assert.equal(first.snapshot.config.id,'default');assert.equal(requests.length,3);assert.ok(requests.every(r=>r.model==='first'));
    assert.deepEqual(requestTools(requests[0]),['bot_tools'],'plain first step must expose only the loader');
    assert.deepEqual(requestTools(requests[1]),['bot_remember','bot_tools'],'discovery must expose only the requested schema');
    assert.doesNotMatch(requestText(requests[0]),/Use present|call present|interacting with the user through the DeepSeek Harness Web GUI|Current DeepSeek Harness Web GUI URL|DeepSeek Harness implementation checkout|sourceId=/);
    assert.ok(requests[0].messages.some(message=>message.role==='user'&&message.content.some(block=>block.type==='text'&&block.text==='我喜欢绿茶')),'the native user message must retain the original text without a source prefix');
    assert.doesNotMatch(requestText(requests[0]),/complete, exact line from the current user message/,'remember guidance must stay deferred');
    const rememberLoad=toolJson(requests[1].messages.findLast(message=>message.role==='tool'));
    assert.deepEqual(rememberLoad.loaded,['bot_remember']);assert.match(rememberLoad.instructions.join('\n'),/complete, exact line from the current user message/,'loading remember must return its execution guidance');
    assert.doesNotMatch((requests[1].system??'')+JSON.stringify(requests[1].messages.filter(message=>message.role==='system')),/complete, exact line from the current user message/,'loading must not append capability guidance to the system prompt');
    assert.ok(!JSON.stringify(requests[1].tools!.find(tool=>tool.name==='bot_remember')!.parameters).includes('sourceId'),'source attribution must remain host-owned');
    assert.equal(memory.memories(scopeKey(scope))[0]?.value,'绿茶');
    assert.equal(memory.memories(scopeKey(scope))[0]?.source,'first');assert.ok(requests[2].messages.some(m=>m.role==='tool'&&JSON.stringify(m.content).includes('Saved the preference')));
    const recentOnlyAsset=await runtime.assets.save(binding.key,{kind:'image',name:'not-attached-this-turn.png',mime:'image/png'},Buffer.from('unread catalog entry'));
    const second=await bridge.run(binding,[msg('second','接着聊')],AbortSignal.timeout(30000));
    assert.equal(second.snapshot.config.id,'sakura');assert.equal(requests.at(-1)!.model,'second');assert.equal(bridge.live.get(binding.sessionId)!.agent.id,binding.sessionId);
    assert.deepEqual(requestTools(requests.at(-1)!),['bot_tools'],'the next turn must reset loaded schemas while retaining history');
    const serialized=JSON.stringify(requests.at(-1)!.messages);assert.ok(serialized.includes('我喜欢绿茶'));assert.ok(serialized.includes('PERSONA_B_FILE'));assert.ok(!JSON.stringify(requests[2].messages).includes('PERSONA_B_FILE'));
    assert.deepEqual(requests.at(-1)!.messages.findLast(message=>message.role==='user'&&message.source?.kind==='user')!.content,[{type:'text',text:'接着聊'}],'recent assets must not be appended to the actual user message');
    assert.doesNotMatch(serialized,/Recent attachments in this session/);assert.ok(!serialized.includes(recentOnlyAsset.id));
    const agent=bridge.live.get(binding.sessionId)!.agent;
    assert.deepEqual(agent.session.snapshotEvents().flatMap(event=>event.type==='user/message'&&event.data.source.kind==='user'?[event.data.content]:[]).at(-1),[{type:'text',text:'接着聊'}],'the persistent native user message must contain no automatic attachment catalog');
    assert.match(requestText(requests.at(-1)!),/Current date and time:/);assert.doesNotMatch(requestText(requests.at(-1)!),/Time sampled while preparing turn|Elapsed since the preceding|Browser time zone for this request|\[model changed:|The working directory changed from/);
    assert.ok(!agent.session.snapshotEvents().some(event=>event.type==='user/message'&&['time-context','model-selection','working-directory'].includes(event.data.source.kind)),'runtime notices must not enter durable user history');
    // This route retains deferred declarations; developer additions/removals decide which tools are active.
    const historyScope={...scope,channelId:'in-history-tools',senderId:'in-history-tools'},historyBinding=sessions.binding(historyScope);
    const historyStart=Date.now();
    let historyTurns=0;
    const historyRun=async(id:string,body:string,reasoningEffort?:'low')=>{
      const model={provider:'bot-fixture-history',model:'first',reasoningEffort};
      const frozen=freezeTurn({...personas.config('default'),model},bots.bot('fixture'),historyScope,[id]);
      // Distinguish snapshots even when the native suite finishes several turns in one second.
      const snapshot=Object.freeze({...frozen,startedAt:historyStart+historyTurns++*60000});
      const start=inHistoryRequests.length;
      const result=await bridge.run(historyBinding,[{...msg(id,body),scope:historyScope}],AbortSignal.timeout(30000),{snapshot});
      assert.deepEqual(result.outputs,[{type:'text',text:'HISTORY_FIXTURE_DONE'}]);
      const steps=inHistoryRequests.slice(start);
      assert.equal(steps.length,historyTurns===1?2:1);
      for(const request of steps){
        const times=request.messages.filter(message=>message.role==='user'&&message.source?.kind==='bot-time');
        assert.equal(times.length,historyTurns,'the first step adds exactly one time notice per turn, including across tool continuations');
        assert.ok(JSON.stringify(times.at(-1)!.content).includes(new Date(snapshot.startedAt).toLocaleString('sv-SE')));
        assert.equal((requestText(request).match(/Current date and time:/g)??[]).length,historyTurns);
        assert.equal(request.reasoningEffort,reasoningEffort??'high');
        assert.equal(request.sessionId,historyBinding.sessionId);assert.equal(request.provider,model.provider);assert.equal(request.model,model.model);
      }
      return steps.at(-1)!;
    };
    const activeDeclarations=(options:GenerateOptions)=>{
      const active=new Set((options.tools??[]).filter(tool=>!tool.deferLoading).map(tool=>tool.name));
      for(const message of options.messages)if(message.role==='developer')for(const block of message.content){if(block.type==='tool-addition')active.add(block.toolName);else if(block.type==='tool-removal')active.delete(block.toolName);}
      return[...active].sort();
    };
    const systemTexts=(options:GenerateOptions)=>[options.system??'',...options.messages.filter(message=>message.role==='system').map(message=>message.content.filter(block=>block.type==='text').map(block=>block.text).join(''))].filter(Boolean);
    const historyChanges=(options:GenerateOptions,type:'tool-addition'|'tool-removal')=>options.messages.some(message=>message.role==='developer'&&message.content.some(block=>block.type===type&&block.toolName==='bot_remember'));
    await historyRun('history-discovery','一起加载记忆和图片工具，不执行操作。');
    assert.deepEqual(activeDeclarations(inHistoryRequests[0]),['bot_tools']);assert.deepEqual(activeDeclarations(inHistoryRequests[1]),['bot_remember','bot_tools','image_generation']);
    const batch=toolJson(inHistoryRequests[1].messages.findLast(message=>message.role==='tool'));
    assert.deepEqual(batch.loaded,['bot_remember','image_generation']);
    const guidance=batch.instructions.join('\n');
    assert.match(guidance,/complete, exact line from the current user message/);
    assert.match(guidance,/Selected image service contract:/);assert.match(guidance,/Preserve exact lettering/);
    assert.doesNotMatch(requestText(inHistoryRequests[0]),/Selected image service contract:|Preserve exact lettering/);
    assert.ok(historyChanges(inHistoryRequests[1],'tool-addition'),'the in-history route must activate the loaded declaration');
    assert.ok(systemTexts(inHistoryRequests[0]).length>0);assert.deepEqual(systemTexts(inHistoryRequests[1]),systemTexts(inHistoryRequests[0]),'loading tools must not append or expand the in-history system prompt');
    await historyRun('history-reset','下一轮直接回答。');
    assert.equal(inHistoryRequests.length,3);assert.deepEqual(activeDeclarations(inHistoryRequests[2]),['bot_tools']);assert.ok(historyChanges(inHistoryRequests[2],'tool-removal'),'the next turn must revoke the previous tool activation');
    assert.deepEqual(systemTexts(inHistoryRequests[2]),systemTexts(inHistoryRequests[0]),'same-persona turn reset must not expand the system prompt');
    assert.equal(memory.memories(historyBinding.key).length,0,'loading a tool must not execute its action');
    const rememberPreference=(id:string,value:string)=>{
      const quote='我喜欢'+value;
      inbox.accept({...msg(id,quote),scope:historyScope});
      memory.remember(historyBinding.key,'drink',value,id,quote);
    };
    rememberPreference('history-tea','乌龙茶');
    const preference=await historyRun('history-preference','喝什么好？');
    const repeated=await historyRun('history-repeat','还有呢？');
    rememberPreference('history-milk','燕麦奶');
    const updated=await historyRun('history-update','换一种呢？');
    const stable=await historyRun('history-stable','继续。');
    const preferences=(request:GenerateOptions)=>requestText(request).match(/乌龙茶|燕麦奶/g)??[];
    assert.deepEqual(preferences(preference),['乌龙茶']);assert.deepEqual(preferences(repeated),['乌龙茶']);
    assert.deepEqual(preferences(updated),['乌龙茶','燕麦奶']);assert.deepEqual(preferences(stable),['乌龙茶','燕麦奶']);
    const low=await historyRun('history-low','你好。','low');
    const restored=await historyRun('history-standard','再聊聊。');
    for(const request of [low,restored]){
      assert.deepEqual(activeDeclarations(request),['bot_tools']);
      assert.match(requestText(request),/一起加载记忆和图片工具/);assert.match(requestText(request),/你好。/);
      assert.match(requestText(request),/HISTORY_FIXTURE_DONE/);
    }
    for(let i=8;i<20;i++){
      const reply=await historyRun('ordinary-'+i,'继续聊聊吧。');
      assert.deepEqual(preferences(reply),['乌龙茶','燕麦奶']);
      assert.deepEqual(activeDeclarations(reply),['bot_tools']);
    }
    await bridge.dispose(historyBinding.sessionId);
    for(const provider of ['fixture-additive','fixture-immediate']){
      const calls:GenerateOptions[]=[];
      routeRequests.set(provider,calls);
      const caller={...scope,channelId:provider,senderId:provider};
      const session=sessions.binding(caller);
      for(let i=0;i<3;i++){
        const id=provider+'-'+i;
        const snapshot=freezeTurn({...personas.config('default'),model:{provider,model:'first'}},bots.bot('fixture'),caller,[id]);
        await bridge.run(session,[{...msg(id,'测试声明 '+i),scope:caller}],AbortSignal.timeout(30000),{snapshot});
      }
      assert.equal(calls.length,4,'one loader step is enough for both tools');
      const [start,loaded,reset,stable]=calls;
      assert.deepEqual(activeDeclarations(start),['bot_tools']);
      assert.deepEqual(activeDeclarations(loaded),['bot_forget_memory','bot_remember','bot_tools']);
      assert.equal(historyChanges(loaded,'tool-addition'),provider==='fixture-additive');
      assert.deepEqual(activeDeclarations(reset),['bot_tools']);
      assert.deepEqual(reset.tools,stable.tools);
      assert.equal(historyChanges(reset,'tool-removal'),false);
      assert.match(requestText(stable),/测试声明 0/);
      await bridge.dispose(session.sessionId);
    }
    const costScope={...scope,channelId:'cost-check',senderId:'cost-check'},costBinding=sessions.binding(costScope);
    const route={provider:'bot-fixture-cost',model:'first'};
    const statsPolicy=bridge.extensions.stats!.policy,originalPrice=statsPolicy.price,previousCompaction=process.env.BOT_COST_COMPACTION;
    const costTurn=async(i:number)=>{
      const id='cost-check-'+i,snapshot=freezeTurn({...personas.config('default'),model:route},bots.bot('fixture'),costScope,[id]);
      await bridge.run(costBinding,[{...msg(id,'COST_INPUT_'+i+' '+'abcd'.repeat(6000)),scope:costScope}],AbortSignal.timeout(30000),{snapshot});
    };
    try{
      statsPolicy.price=(provider,model,at)=>provider===route.provider?{currency:'CNY',input:1,read:0.01,output:3}:originalPrice(provider,model,at);
      delete process.env.BOT_COST_COMPACTION;
      for(let i=0;i<10;i++)await costTurn(i);
      assert.equal(costSummaries,0,'cost-based compaction must be opt-in');
      const samples=bridge.extensions.stats!.recentUsage(costBinding.sessionId,4);
      assert.equal(samples.length,4);assert.ok(samples.every(row=>row.cost&&row.provider===route.provider));
      process.env.BOT_COST_COMPACTION='1';
      await costTurn(10);
      assert.equal(costSummaries,1,'cold measured inputs below native capacity pressure should trigger one profitable summary');
      const after=requestText(costRequests.at(-1)!);
      assert.match(after,/SYNTHETIC_CHECKPOINT/);assert.doesNotMatch(after,/COST_INPUT_0 /);
      for(const i of [7,8,9,10])assert.ok(after.includes('COST_INPUT_'+i+' '),'recent turns must remain verbatim');
      await costTurn(11);assert.equal(costSummaries,1);
    }finally{
      statsPolicy.price=originalPrice;
      if(previousCompaction===undefined)delete process.env.BOT_COST_COMPACTION;else process.env.BOT_COST_COMPACTION=previousCompaction;
      await bridge.dispose(costBinding.sessionId);
    }
    const stagedFixture=(id:string)=>{
      const stageScope={...scope,channelId:id,senderId:id},stageBinding=sessions.binding(stageScope),input={...msg(id,'执行本轮分阶段输出测试。'),scope:stageScope};
      const snapshot=freezeTurn({...personas.config('default'),model:{provider:'bot-fixture-staged',model:'first'}},bots.bot('fixture'),stageScope,[id]);
      const script:{steps:StagedStep[];calls:number;failAttempt?:boolean}={steps:[],calls:0};stagedCases.set(stageBinding.sessionId,script);
      return{binding:stageBinding,input,snapshot,script};
    };
    const staged=stagedFixture('staged-delivery');
    inbox.accept(staged.input);
    const stagedAsset=await runtime.assets.save(staged.binding.key,{kind:'file',name:'staged-output.txt',mime:'text/plain'},Buffer.from('STAGED_ARTIFACT'));
    staged.script.steps.push({text:'FIRST_PROGRESS',tool:{name:'bot_tools',args:{names:['bot_send_file']}}},{text:'SECOND_PROGRESS',tool:{name:'bot_send_file',args:{assetId:stagedAsset.id}}},{text:'FINAL_PROGRESS'});
    let enterStage!:()=>void,releaseStage!:()=>void;const stageEntered=new Promise<void>(resolve=>enterStage=resolve),stageGate=new Promise<void>(resolve=>releaseStage=resolve);
    const stagedText:Array<{turnId:string;text:string}>=[];
    const stagedWork=bridge.run(staged.binding,[staged.input],AbortSignal.timeout(30000),{snapshot:staged.snapshot,onText:async(event:{turnId:string;text:string})=>{
      const firstBody=bridge.live.get(staged.binding.sessionId)!.agent.session.snapshotEvents().find(e=>e.type==='assistant/message');
      assert.ok(firstBody);assert.equal(repos.telemetry.metrics.findTurnMetric(`inbox:${staged.binding.key}:${staged.input.id}`)?.modelFirstTextAt,firstBody.time);
      stagedText.push(event);assert.equal(bridge.live.get(staged.binding.sessionId)!.assets.length,0,'pre-tool text must be delivered before the business tool registers its artifact');
      if(event.text==='FIRST_PROGRESS'){enterStage();await stageGate;}
    }});
    try{
      await Promise.race([stageEntered,stagedWork.then(()=>{throw Error('the native pre-tool text callback was not reached');})]);
      assert.deepEqual(stagedText.map(event=>event.text),['FIRST_PROGRESS']);assert.equal(staged.script.calls,1,'model execution must pause while text delivery is pending');
      assert.equal(bridge.live.get(staged.binding.sessionId)!.loadedTools.size,0,'even the loader must wait for preceding text delivery');
      const stagedParent=bridge.live.get(staged.binding.sessionId)!.agent;
      const childId='staged-child-'+staged.binding.sessionId;stagedCases.set(childId,{steps:[{text:'CHILD_PRIVATE_BODY'}],calls:0});
      const stagedChild=await ctx.agents.create({sessionId:childId as any,meta:{parentSession:stagedParent.id,origin:'subagent'},agentOptions:{provider:'bot-fixture-staged',model:'first'}});
      try{stagedChild.agent.followup({id:MessageId('staged-child-input'),role:'user',source:{kind:'user'},content:[{type:'text',text:'只向父任务返回子任务结果。'}]});await stagedChild.agent.whenIdle();assert.deepEqual(stagedText.map(event=>event.text),['FIRST_PROGRESS'],'child text must not enter the parent channel callback');}finally{await stagedChild.dispose();}
      releaseStage();const result=await stagedWork;
      assert.deepEqual(stagedText.map(event=>event.text),['FIRST_PROGRESS','SECOND_PROGRESS'],'pre-tool text must be delivered once in native message order');
      assert.ok(stagedText.every(event=>event.turnId===result.turnId),'staged text must retain the native turn identity');
      assert.deepEqual(result.outputs,[{type:'text',text:'FINAL_PROGRESS'},{type:'asset',assetId:stagedAsset.id}],'final output must contain only the unsent ending and one artifact');
      assert.doesNotMatch(JSON.stringify({stagedText,outputs:result.outputs}),/STAGED_PRIVATE_REASONING|CHILD_PRIVATE_BODY|registeredForDelivery|deliveryState|"loaded"/);
    }finally{releaseStage();await stagedWork.catch(()=>{});await bridge.dispose(staged.binding.sessionId);}
    const collected=stagedFixture('staged-without-callback');
    collected.script.steps.push({text:'COLLECTED_FIRST',tool:{name:'bot_tools',args:{names:['bot_session']}}},{text:'COLLECTED_SECOND',tool:{name:'bot_session',args:{action:'status'}}},{text:'COLLECTED_FINAL'});
    const collectedResult=await bridge.run(collected.binding,[collected.input],AbortSignal.timeout(30000),{snapshot:collected.snapshot});
    assert.equal(collectedResult.outputs.filter(output=>output.type==='text').map(output=>output.text).join('\n\n'),'COLLECTED_FIRST\n\nCOLLECTED_SECOND\n\nCOLLECTED_FINAL','a consumer without onText must receive every completed assistant body in order');
    assert.doesNotMatch(JSON.stringify(collectedResult.outputs),/STAGED_PRIVATE_REASONING|"sessionId"|"loaded"/);await bridge.dispose(collected.binding.sessionId);
    const failedAttempt=stagedFixture('staged-failed-attempt');failedAttempt.script.failAttempt=true;const failedAttemptText:string[]=[];
    inbox.accept(failedAttempt.input);
    await assert.rejects(bridge.run(failedAttempt.binding,[failedAttempt.input],AbortSignal.timeout(30000),{snapshot:failedAttempt.snapshot,onText:async(event:{turnId:string;text:string})=>{failedAttemptText.push(event.text);}}));
    assert.deepEqual(failedAttemptText,[],'text from a failed streaming attempt must never be delivered');await bridge.dispose(failedAttempt.binding.sessionId);
    assert.equal(repos.telemetry.metrics.findTurnMetric(`inbox:${failedAttempt.binding.key}:${failedAttempt.input.id}`)?.modelFirstTextAt,undefined);
    const rejected=stagedFixture('staged-rejected-callback');
    const rejectedAsset=await runtime.assets.save(rejected.binding.key,{kind:'file',name:'not-delivered.txt',mime:'text/plain'},Buffer.from('MUST_NOT_REGISTER'));
    rejected.script.steps.push({tool:{name:'bot_tools',args:{names:['bot_send_file']}}},{text:'REJECTED_PROGRESS',tool:{name:'bot_send_file',args:{assetId:rejectedAsset.id}}},{text:'MUST_NOT_CONTINUE'});
    const rejectedText:string[]=[];
    await assert.rejects(bridge.run(rejected.binding,[rejected.input],AbortSignal.timeout(30000),{snapshot:rejected.snapshot,onText:async(event:{turnId:string;text:string})=>{rejectedText.push(event.text);throw Error('STAGED_DELIVERY_REJECTED');}}));
    assert.deepEqual(rejectedText,['REJECTED_PROGRESS']);assert.equal(bridge.live.get(rejected.binding.sessionId)!.assets.length,0,'a rejected text delivery must stop the following business tool');assert.equal(rejected.script.calls,2,'a rejected callback must stop model continuation');await bridge.dispose(rejected.binding.sessionId);
    const historySeq=agent.session.seq;
    const progressText=await bridge.formatProgress(binding,first.snapshot,{stage:'image',elapsedSeconds:60},AbortSignal.timeout(5000));
    assert.equal(progressText,'这一步还在处理喵，暂时没有最终结果。');assert.equal(agent.session.seq,historySeq);
    assert.equal(progressRequests[0].model,'first');assert.match(progressRequests[0].system! ,/PERSONA_A/);assert.equal(progressRequests[0].tools,undefined);assert.equal(progressRequests[0].maxTokens,256);assert.equal(progressRequests[0].sessionId,undefined);assert.doesNotMatch(progressText,/PRIVATE_REASONING/);
    const progressBefore=bridge.extensions.stats!.query({range:'all',kind:'progress'}).summary.calls;
    progressFails=true;await assert.rejects(bridge.formatProgress(binding,first.snapshot,{stage:'model',elapsedSeconds:120},AbortSignal.timeout(5000)),/fixture progress failure/);progressFails=false;
    const progressStats=bridge.extensions.stats!.query({range:'all',kind:'progress'});assert.equal(progressStats.summary.calls,progressBefore+1);assert.ok(progressStats.summary.unknownUsageCalls>=1);

    // A frozen foreground snapshot survives first-time session initialization.
    const frozenScope={...scope,channelId:'frozen-progress',senderId:'frozen-progress'};const frozenBinding=sessions.binding(frozenScope);
    const frozenSnapshot=freezeTurn(personas.config('default'),bots.bot('fixture'),frozenScope,['frozen-progress']);
    const frozenRun=await bridge.run(frozenBinding,[{...msg('frozen-progress','继续处理'),scope:frozenScope}],AbortSignal.timeout(30000),{snapshot:frozenSnapshot});
    assert.equal(frozenRun.snapshot.config.id,'default');assert.equal(requests.at(-1)!.model,'first');assert.ok(JSON.stringify(requests.at(-1)!.messages).includes('PERSONA_A'));
    await bridge.dispose(frozenBinding.sessionId);

    // Observe a real tool event while its local implementation is still pending.
    let enterTool!:()=>void,releaseTool!:()=>void;const toolEntered=new Promise<void>(r=>enterTool=r),toolRelease=new Promise<void>(r=>releaseTool=r);
    const originalRun=runtime.media.run.bind(runtime.media);const toolStages:string[]=[];
    runtime.media.run=async(...args)=>{if(args[1]==='social_read'){enterTool();await toolRelease;return{text:'fixture source',assetIds:[]};}return originalRun(...args);};
    try{
      mediaCall={name:'bot_read_social',args:{url:'https://example.com/fixture'}};
      const toolRun=bridge.run(binding,[msg('long-progress-tool','查找资料')],AbortSignal.timeout(30000),{onProgress:stage=>toolStages.push(stage)});
      await Promise.race([toolEntered,toolRun.then(()=>{throw Error('fixture tool was not entered');})]);assert.equal(toolStages.at(-1),'search');
      await assert.rejects(bridge.run(binding,[msg('overlapping-background','后台请求')],AbortSignal.timeout(5000)),/SESSION_BUSY/);
      const during=await bridge.formatProgress(binding,bridge.live.get(binding.sessionId)!.snapshot,{stage:'search',elapsedSeconds:60},AbortSignal.timeout(5000));assert.ok(during);assert.equal(toolStages.at(-1),'search');
      releaseTool();await toolRun;assert.equal(toolStages.at(-1),'model');
    }finally{releaseTool();runtime.media.run=originalRun;}

    const tools=ctx.tools.schemas(agent).map(t=>t.name);assert.ok(tools.includes('media_download'));assert.ok(tools.includes('media_analysis'));assert.ok(!tools.includes('bot_media'));assert.ok(tools.includes('media_transform'));assert.ok(!tools.includes(shell));assert.ok(!tools.includes('spawn_agent'));
    const beforeDeniedLoad=[...bridge.live.get(binding.sessionId)!.loadedTools];
    const deniedLoad=await execTool(ctx,{name:'bot_tools',arguments:{names:[shell]},callId:ToolCallId('ordinary-load-host-tool'),agent,signal:AbortSignal.timeout(5000)});
    assert.equal(deniedLoad.isError,true);assert.match(JSON.stringify(deniedLoad),/TOOL_NOT_AVAILABLE/);assert.deepEqual([...bridge.live.get(binding.sessionId)!.loadedTools],beforeDeniedLoad,'a rejected load must not alter tool disclosure');
    for(const name of ['bot_stats','bot_evolve','bot_model','bot_persona','bot_image_control']){assert.ok(!tools.includes(name),`${name} schema must be hidden from ordinary channel callers`);const denied=await execTool(ctx,{name,arguments:name==='bot_stats'?{range:'all'}:{action:name==='bot_evolve'?'status':'list'},callId:ToolCallId('ordinary-'+name),agent,signal:AbortSignal.timeout(5000)});assert.equal(denied.isError,true,`${name} must deny ordinary channel callers`);}
    for(const name of ['bot_session','bot_skills'])assert.ok(tools.includes(name),`${name} basic schema must be available to ordinary users`);
    for(const action of ['help','status','list']){const result=toolJson(await execTool(ctx,{name:'bot_session',arguments:{action},callId:ToolCallId('ordinary-session-'+action),agent,signal:AbortSignal.timeout(5000)}));assert.equal(result.action,action);if(action==='status')assert.equal(result.sessionId,binding.sessionId);if(action==='list')assert.ok(result.sessions.every((item:any)=>item.sessionId===binding.sessionId));}
    const ordinarySkills=toolJson(await execTool(ctx,{name:'bot_skills',arguments:{action:'list'},callId:ToolCallId('ordinary-skills-list'),agent,signal:AbortSignal.timeout(5000)}));assert.ok(ordinarySkills.skills.length>0);assert.ok(ordinarySkills.skills.every((item:any)=>item.enabled===true));noHostPaths(ordinarySkills);
    const ordinarySkillWrite=await execTool(ctx,{name:'bot_skills',arguments:{action:'disable',name:'image-generation'},callId:ToolCallId('ordinary-skills-disable'),agent,signal:AbortSignal.timeout(5000)});assert.equal(ordinarySkillWrite.isError,true);
    assert.equal(ctx.permissionPresets.current(agent.session),'read-only');assert.ok(tools.includes('skill'));
    const hidden=await execTool(ctx,{name:'skill',arguments:{name:'private-global-skill'},callId:ToolCallId('hidden-skill'),agent,signal:AbortSignal.timeout(5000)});assert.equal(hidden.isError,true);
    const denied=await execTool(agent.ctx,{name:shell,arguments:{command:shellOutput('should-not-run')},callId:ToolCallId('denied'),agent,signal:AbortSignal.timeout(5000)});assert.equal(denied.isError,true);
    runtime.saveBot({...bots.bot('fixture'),trustedUsers:['alice']});
    await bridge.run(binding,[msg('trusted','可信私聊测试')],AbortSignal.timeout(30000));
    assert.equal(ctx.permissionPresets.current(agent.session),'danger-full-access');assert.ok(ctx.tools.schemas(agent).some(t=>t.name===shell));
    const executed=await execTool(ctx,{name:shell,arguments:{command:shellOutput('trusted-fixture')},callId:ToolCallId('trusted-command'),agent,signal:AbortSignal.timeout(15000)});assert.equal(executed.isError,false,JSON.stringify(executed));
    const logBody='entry before\n'.repeat(330)+'MIDDLE_LOG_MARKER\n'+'entry after\n'.repeat(300);
    const logDirectory=ctx.workingDirectory.get(agent.session);
    await writeFile(path.join(logDirectory,'test-run.log'),logBody);
    mediaCall={name:shell,args:{command:shell==='pwsh'?"Get-Content -Raw -LiteralPath './test-run.log'":"cat -- './test-run.log'"}};
    readExcerpt=options=>{
      const preview=toolJson(options.messages.findLast(message=>message.role==='tool'));
      assert.equal(preview.page.source,shell);assert.ok(preview.incomplete);
      assert.doesNotMatch(preview.text+preview.tail,/MIDDLE_LOG_MARKER/);
      return{ref:preview.page.ref,limit:160,query:'MIDDLE_LOG_MARKER'};
    };
    await bridge.run(binding,[msg('log-preview','读取日志中段')],AbortSignal.timeout(30000));
    assert.match(toolJson(requests.at(-1)!.messages.findLast(message=>message.role==='tool')).text,/MIDDLE_LOG_MARKER/);
    // Job directories add only .bot/jobs/<job> below the already isolated scope workspace.
    assert.equal(historyLocations.find(binding.sessionId),undefined,'turns must not create automatic readable exports');
    const originalCwd=ctx.workingDirectory.get(agent.session),customRoot=path.join(process.env.BOT_TEST_TMP!,'cwd 空格 & literal'),customBot={...bots.bot('fixture'),workingDirectory:customRoot},customCwd=sessionWorkingDirectory(customBot,binding.key,binding.sessionId,home);await mkdir(customRoot,{recursive:true});await writeFile(path.join(originalCwd,'workspace-proof.txt'),'CUSTOM_WORKSPACE_PROOF');await writeFile(path.join(customRoot,'keep-user-file.txt'),'KEEP_USER_FILE');
    runtime.saveBot(customBot);assert.equal(ctx.workingDirectory.get(agent.session),originalCwd,'saving does not mutate the current turn cwd');
    await bridge.run(binding,[msg('workspace-switch','在指定目录中继续对话')],AbortSignal.timeout(30000));assert.equal(agent.id,binding.sessionId);assert.equal(ctx.workingDirectory.get(agent.session),await realpath(customCwd));assert.ok(JSON.stringify(requests.at(-1)!.messages).includes('我喜欢绿茶'));
    await assert.rejects(readFile(path.join(originalCwd,'workspace-proof.txt')),{code:'ENOENT'});
    assert.doesNotMatch(requestText(requests.at(-1)!),/The working directory changed from/);assert.ok(!agent.session.snapshotEvents().some(event=>event.type==='user/message'&&event.data.source.kind==='working-directory'),'actual cwd changes retain their directory event and context without adding a user notice');
    const inDirectory=await execTool(ctx,{name:shell,arguments:{command:shell==='pwsh'?"Get-Content -LiteralPath './workspace-proof.txt'":"cat -- './workspace-proof.txt'"},callId:ToolCallId('workspace-command'),agent,signal:AbortSignal.timeout(15000)});assert.equal(inDirectory.isError,false,JSON.stringify(inDirectory));assert.ok(JSON.stringify(inDirectory).includes('CUSTOM_WORKSPACE_PROOF'),JSON.stringify(inDirectory));
    const delivered=await execTool(ctx,{name:'bot_send_file',arguments:{path:'workspace-proof.txt'},callId:ToolCallId('workspace-file'),agent,signal:AbortSignal.timeout(5000)});assert.equal(delivered.isError,false,JSON.stringify(delivered));
    assert.deepEqual(toolJson(await execTool(ctx,{name:'bot_tools',arguments:{names:['bot_send_file']},callId:ToolCallId('parent-load-before-child'),agent,signal:AbortSignal.timeout(5000)})).loaded,['bot_send_file']);
    const child=await ctx.agents.create({sessionId:('child-'+binding.sessionId) as any,meta:{parentSession:agent.id,origin:'subagent'},agentOptions:{provider:'bot-fixture',model:'second'}});
    assert.equal(ctx.workingDirectory.get(child.agent.session),await realpath(customCwd));
    const disposeChildCompletion=child.agent.ctx.tools.register({name:'structured_output',description:'fixture completion',parameters:{type:'object',properties:{},additionalProperties:false},output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:String(value)}]},execute:async()=>'CHILD_COMPLETION_OK'});
    try{
      // The disclosure executor owns the model-facing list; the registry owns admission.
      const empty=new Set<string>();
      const childToolSet=await ctx.tools.resolve({agent:child.agent,modelSelection:child.agent.model.current()!,signal:AbortSignal.timeout(5000)});
      const childVisible=ctx.tools.schemas(child.agent,childToolSet).map(tool=>tool.name).filter(name=>visibleTool(name,empty)).sort();
      childToolSet.dispose();
      assert.deepEqual(childVisible,['bot_tools','structured_output'],'a child completion tool must be visible without loading');
      assert.equal(ctx.tools.schemas(agent).some(tool=>tool.name==='structured_output'),false,'the child completion definition must not enter the root registry');
      assert.equal(ctx.tools.schemas(agent).map(tool=>tool.name).filter(name=>visibleTool(name,empty)).includes('structured_output'),false,'the root turn must not declare the child completion tool');
      const completed=await execTool(ctx,{name:'structured_output',arguments:{},callId:ToolCallId('child-completion'),agent:child.agent,signal:AbortSignal.timeout(5000)});
      assert.equal(completed.isError,false,JSON.stringify(completed));assert.ok(completed.content.some(block=>block.type==='text'&&block.text==='CHILD_COMPLETION_OK'),'child completion must pass both channel guards');
    }finally{disposeChildCompletion();}
    assert.equal(ctx.tools.schemas(child.agent).some(tool=>tool.name==='structured_output'),false,'the temporary completion definition must be disposed');
    child.agent.followup({id:MessageId('child-disclosure'),role:'user',content:[{type:'text',text:'确认子任务的独立上下文'}],source:{kind:'user'}});await child.agent.whenIdle();
    const initialChildRequest=requests.filter(request=>request.sessionId===child.agent.id).at(-1)!;
    assert.deepEqual(requestTools(initialChildRequest),['bot_tools'],'a child must not inherit its parent loaded schemas');
    assert.doesNotMatch(requestText(initialChildRequest),/Use present|call present|interacting with the user through the DeepSeek Harness Web GUI|Current DeepSeek Harness Web GUI URL|DeepSeek Harness implementation checkout/);
    assert.ok(bridge.live.get(binding.sessionId)!.loadedTools.has('bot_send_file'),'a child turn must not clear its parent loaded set');
    assert.deepEqual(toolJson(await execTool(ctx,{name:'bot_tools',arguments:{names:['skill']},callId:ToolCallId('child-load-only'),agent:child.agent,signal:AbortSignal.timeout(5000)})).loaded,['skill']);
    assert.equal(bridge.live.get(binding.sessionId)!.loadedTools.has('skill'),false,'loading in a child must not disclose tools in the parent');
    runtime.saveBot({...bots.bot('fixture'),configId:'default'});updateSettings({model:{provider:'bot-fixture',model:'first'}});await bridge.run(binding,[msg('switch-back','父轮切回默认')],AbortSignal.timeout(30000));
    child.agent.followup({id:MessageId('child-input'),role:'user',content:[{type:'text',text:'子任务沿用创建时的配置'}],source:{kind:'user'}});await child.agent.whenIdle();
    const childRequest=requests.find(r=>r.sessionId===child.agent.id)!;assert.equal(childRequest?.model,'second');assert.ok(JSON.stringify(childRequest.messages).includes('PERSONA_B'));
    let childCancelled=false;const cancelChild=child.agent.cancel.bind(child.agent);child.agent.cancel=(cause)=>{childCancelled=true;return cancelChild(cause);};
    runtime.saveBot({...bots.bot('fixture'),trustedUsers:[]});
    assert.equal(childCancelled,true,'revocation cancels children even after the parent inbox turn has finished');
    const revoked=await execTool(ctx,{name:shell,arguments:{command:shellOutput('must-not-run')},callId:ToolCallId('revoked-child'),agent:child.agent,signal:AbortSignal.timeout(5000)});assert.equal(revoked.isError,true);await child.dispose();
    await bridge.dispose(binding.sessionId);
    await bridge.run(binding,[msg('third','重启恢复历史')],AbortSignal.timeout(30000));assert.ok(JSON.stringify(requests.at(-1)!.messages).includes('我喜欢绿茶'));assert.equal(ctx.workingDirectory.get(bridge.live.get(binding.sessionId)!.agent.session),await realpath(customCwd));
    await ctx.credentials.set(credentialRef('BOT_TEST_ANALYSIS_KEY'),'fixture-analysis-key');
    const inherited=await runtime.media.analysisProvider!.resolve(personas.config('default'),'asr');assert.equal(inherited.endpoint.baseUrl,'https://fixture.invalid/v1');assert.equal(inherited.endpoint.model,'first');assert.equal(inherited.apiKey,'fixture-analysis-key');
    const skill=await execTool(ctx,{name:'skill',arguments:{name:'media-analysis'},callId:ToolCallId('analysis-skill'),agent:bridge.live.get(binding.sessionId)!.agent,signal:AbortSignal.timeout(5000)});assert.equal(skill.isError,false);const skillText=JSON.stringify(skill.content);assert.ok(skillText.includes('media_analysis'));assert.doesNotMatch(skillText,/resourceBase|workingDirectory|asset:\/\//,'bundled skill reads must not expose local resource paths');
    const imageSkill=await execTool(ctx,{name:'skill',arguments:{name:'image-generation'},callId:ToolCallId('image-skill-contract'),agent:bridge.live.get(binding.sessionId)!.agent,signal:AbortSignal.timeout(5000)});assert.equal(imageSkill.isError,false);const imageSkillText=JSON.stringify(imageSkill.content);assert.match(imageSkillText,/Selected image service contract/);assert.ok(imageSkillText.includes('protocol'),'image capability contract must report protocol');assert.ok(imageSkillText.includes('model'),'image capability contract must report model');assert.doesNotMatch(imageSkillText,/workflowPath|COMFYUI|[A-Za-z]:\\/,'image skill context must not expose service paths');
    const frozenComfyInstructions=bridge.live.get(binding.sessionId)!.skills['image-generation'].serviceInstructions!.comfyui;
    const openAiInstructions=imageSkill.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('\n');
    assert.ok(!openAiInstructions.includes(frozenComfyInstructions),'OpenAI image skill must not include ComfyUI instructions');
    assert.doesNotMatch(openAiInstructions,/"workflowModel"/,'OpenAI image skill must not include ComfyUI model metadata');
    const imageLive=bridge.live.get(binding.sessionId)!,originalImageSnapshot=imageLive.snapshot;
    const comfyWorkflowPath=path.join(customCwd,'image-skill-workflow.json');
    const comfyConfig={...originalImageSnapshot.config,media:{...originalImageSnapshot.config.media,image:{enabled:true,protocol:'comfyui' as const}}};
    const comfySettings=imageServiceSettingsSchema.parse({...originalImageSnapshot.imageServiceSettings,imageProtocol:'comfyui',comfyUiWorkflowPath:comfyWorkflowPath});
    const writeComfyWorkflow=(checkpoint:string)=>writeFile(comfyWorkflowPath,JSON.stringify({
      '1':{class_type:'UNETLoader',inputs:{unet_name:checkpoint}},
      '2':{class_type:'KSampler',inputs:{model:['1',0]}},
      '3':{class_type:'VAEDecode',inputs:{samples:['2',0]}},
      '4':{class_type:'SaveImage',inputs:{images:['3',0]}},
    }));
    const readComfyModel=async(callId:string)=>{
      const comfySkill=await execTool(ctx,{name:'skill',arguments:{name:'image-generation'},callId:ToolCallId(callId),agent:imageLive.agent,signal:AbortSignal.timeout(5000)});
      assert.equal(comfySkill.isError,false);const comfySkillText=comfySkill.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('\n');
      assert.ok(comfySkillText.includes(frozenComfyInstructions),'ComfyUI skill reads must return the frozen service instructions to the model');
      assert.doesNotMatch(comfySkillText,/workflowPath|[A-Za-z]:\\|models\//,'ComfyUI guidance must expose checkpoint basenames without service or model paths');
      assert.ok(!comfySkillText.includes(comfyWorkflowPath),'ComfyUI model context must not expose the configured workflow path');
      const contract=/Selected image service contract: (\{.*\})\. Use only these reported capabilities/.exec(comfySkillText);
      assert.ok(contract,'image skill must include its structured service contract');
      return JSON.parse(contract[1]).workflowModel;
    };
    try{
      await writeComfyWorkflow('models/krea-2-turbo.safetensors');
      imageLive.snapshot=freezeTurn(comfyConfig,bots.bot('fixture'),binding.scope,[],undefined,'zh',comfySettings);
      const expectedKrea={family:'krea2',variant:'turbo',checkpoints:['krea-2-turbo.safetensors']};
      assert.deepEqual(await readComfyModel('comfy-image-skill'),expectedKrea);
      await writeComfyWorkflow('models/anima-aesthetic.safetensors');
      assert.deepEqual(await readComfyModel('comfy-image-skill-frozen'),expectedKrea,'workflow changes must not alter current-turn skill metadata');
      imageLive.snapshot=freezeTurn(comfyConfig,bots.bot('fixture'),binding.scope,[],undefined,'zh',comfySettings);
      assert.deepEqual(await readComfyModel('comfy-image-skill-next'),{family:'anima',variant:'aesthetic',checkpoints:['anima-aesthetic.safetensors']});
    }finally{imageLive.snapshot=originalImageSnapshot;await rm(comfyWorkflowPath,{force:true});}
    for(let i=0;i<12;i++)await bridge.run(binding,[msg(`long-${i}`,`合成历史第${i}轮：`+'The fixture contains repeated context material for deterministic compression. '.repeat(140))],AbortSignal.timeout(30000));
    assert.ok(compactions>0,'long context should trigger native automatic compaction');assert.ok(bridge.live.get(binding.sessionId)!.agent.session.snapshotEvents().some(e=>String(e.type)==='compaction/end'));
    const pixels=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP8z4AdMOEQH6QSAM1BAQ/oQeJvAAAAAElFTkSuQmCC','base64');
    // Real image admission verifies actual decodable pixels, not an attachment path placeholder.
    const asset=await runtime.assets.save(binding.key,{kind:'image',name:'reference.png',mime:'image/png'},pixels);
    const transformAgent=bridge.live.get(binding.sessionId)!.agent;
    const transformed=await Promise.all(['png','webp'].map(format=>execTool(ctx,{name:'media_transform',arguments:{operation:'image_convert',inputs:[asset.id],format},callId:ToolCallId('local-transform-'+format),agent:transformAgent,signal:AbortSignal.timeout(15000)})));
    for(let i=0;i<transformed.length;i++){
      const result=toolJson(transformed[i]);assert.equal(result.registeredForDelivery,true);assert.equal(result.assetIds.length,1);
      const output=assets.asset(binding.key,result.assetIds[0]);assert.equal(output.mime,i===0?'image/png':'image/webp');assert.ok((await runtime.assets.read(binding.key,output.id)).length>0);
      const job=repos.media.jobs.findJob(output.jobId!)!;assert.equal(path.dirname(job.directory!),path.join(job.workspace!,'.bot','jobs'));
    }
    const mediaSequence=async(input:InboundMessage,name:'media_analysis'|'image_generation',...calls:Record<string,unknown>[])=>{
      const count=calls.length;
      const next=async()=>{
        mediaCall={name,args:calls.shift()!};
        if(calls.length)beforeTool=next;
      };
      await next();
      const result=await bridge.run(binding,[input],AbortSignal.timeout(30000));
      const messages=requests.at(-1)!.messages.filter(message=>message.role==='tool').slice(-count);
      assert.equal(messages.length,count);
      return {result,values:messages.map(toolJson),pixels:messages.map(message=>message.content.filter(block=>block.type==='image').length)};
    };
    const currentPhoto=msg('current-photo','直接查看这次消息上传的参考照片');currentPhoto.attachments=[{kind:'image',name:'reference.png',mime:'image/png',handle:asset.id}];
    currentPhoto.quoted={attachments:currentPhoto.attachments};
    mediaCall={name:'media_analysis',args:{inputs:[asset.id]}};
    await bridge.run(binding,[currentPhoto],AbortSignal.timeout(30000));const currentPhotoUser=requests.at(-1)!.messages.findLast(m=>m.role==='user'&&m.content.some(block=>block.type==='text'&&block.text===currentPhoto.text))!;assert.equal(currentPhotoUser.role,'user');assert.ok(currentPhotoUser.content.some(b=>b.type==='image'),'current user attachment must deliver native image pixels');assert.deepEqual(currentPhotoUser.content.filter(b=>b.type==='text'),[{type:'text',text:currentPhoto.text}],'visible user text must contain no attachment metadata');assert.ok(currentPhotoUser.content.some(b=>b.type==='text'&&b.text===currentPhoto.text));assert.doesNotMatch(JSON.stringify(currentPhotoUser.content),/\[sourceId=/);
    const photoContext=requests.at(-1)!.messages.findLast(m=>m.source?.kind==='bot-attachments')!;assert.ok(photoContext);assert.ok(JSON.stringify(photoContext.content).includes(asset.id),'internal context must retain the tool asset identity');
    assert.equal(currentPhotoUser.content.filter(block=>block.type==='image').length,1,'quoting the same attachment does not insert another copy of its pixels');
    const photoAnalysis=requests.at(-1)!.messages.findLast(message=>message.role==='tool')!;
    assert.equal(toolJson(photoAnalysis).coverage,'NATIVE_CHAT_IMAGE_PIXELS');
    assert.ok(!photoAnalysis.content.some(block=>block.type==='image'),'media_analysis must not append pixels already supplied on this turn');
    assert.deepEqual(bridge.live.get(binding.sessionId)!.agent.session.snapshotEvents().flatMap(e=>e.type==='user/message'&&e.data.source.kind==='user'?[e.data.content]:[]).at(-1),currentPhotoUser.content,'persisted user bubble must remain clean');
    // Exercise the production adapter's encoding seam with a local provider callback, never a network provider.
    const imageBlock=currentPhotoUser.content.find(b=>b.type==='image')!;assert.equal(imageBlock.offloaded,undefined);
    const pixelProvider=fauxProvider({provider:'pixel-wire-fixture',models:[{id:'vision',input:['text','image']}]});let encodedImage:{data:string;mimeType:string}|undefined;let providerContextHasAsset=false;
    pixelProvider.setResponses([(context)=>{for(const message of context.messages){if(message.role!=='user'||!Array.isArray(message.content))continue;const candidate=message.content.find(b=>b.type==='image');if(candidate){encodedImage=candidate;}}providerContextHasAsset=JSON.stringify(context.messages).includes(asset.id);return fauxAssistantMessage('PIXELS_RECEIVED');}]);
    const pixelProfile:ResolvedPiAiProviderProfile={provider:'pixel-wire-fixture',displayName:'Local pixel encoding fixture',piProvider:pixelProvider.provider,streamIdleTimeoutMs:10000,maxRequestImageBytes:1048576,maxRequestImages:50,imageOffloadCountQuantum:10,requestImagePixelBudget:1048576,requestImageMaxBytes:1048576,retryPolicy:resolveRetryPolicy(undefined,'pixel-fixture'),modelErrors:new Map(),configuredMaxTokens:new Map()};
    const pixelProfiles=new Map([['pixel-wire-fixture',pixelProfile]]);const pixelAdapter=new PiAiAdapter({profiles:()=>pixelProfiles,resolveApiKey:async()=>undefined,resolveAttachments:()=>ctx.attachments,auth:{credentials:new InMemoryCredentialStore(),authContext:{env:async()=>undefined,fileExists:async()=>false}}});
    const pixelChunks:StreamChunk[]=[];for await(const chunk of pixelAdapter.stream({...requests.at(-1)!,provider:'pixel-wire-fixture',model:'vision',messages:[currentPhotoUser,photoContext],tools:[],signal:AbortSignal.timeout(10000)}))pixelChunks.push(chunk);
    assert.ok(encodedImage,'production adapter must pass actual base64 pixels to provider callback');assert.equal(providerContextHasAsset,true);const encodedVariant=await ctx.attachments.readImageRequest(imageBlock.attachment,pixelAdapter.imageRequestTarget('pixel-wire-fixture','vision',imageBlock.attachment));assert.deepEqual(Buffer.from(encodedImage.data,'base64'),Buffer.from(encodedVariant.data));assert.equal(encodedImage.mimeType,encodedVariant.mediaType);assert.equal(encodedVariant.width,8);assert.equal(encodedVariant.height,8);assert.ok(pixelChunks.some(c=>c.type==='block-end'&&c.block.type==='text'&&c.block.text.includes('PIXELS_RECEIVED')));
    mediaCall={name:'media_analysis',args:{inputs:[asset.id]}};
    await bridge.run(binding,[msg('pixels','读取刚才的图片')],AbortSignal.timeout(30000));
    assert.ok(requests.at(-1)!.messages.findLast(message=>message.role==='tool')?.content.some(block=>block.type==='image'),'the same attachment can be supplied again in a later turn');
    const table='field,value\n'+'start,sample\n'.repeat(2000)+'middle,NEEDLE_CSV\n'+'end,sample\n'.repeat(2000);
    const csv=await runtime.assets.save(binding.key,{kind:'file',name:'fixture.csv',mime:'text/csv'},Buffer.from(table));
    mediaCall={name:'media_analysis',args:{inputs:[csv.id]}};
    readExcerpt=options=>{
      const excerpt=toolJson(options.messages.findLast(message=>message.role==='tool'));
      assert.equal(excerpt.page.source,'media_analysis');assert.ok(excerpt.incomplete);
      assert.equal(excerpt.page.totalChars,table.length);
      assert.doesNotMatch(excerpt.text+excerpt.tail,/NEEDLE_CSV/);
      return{ref:excerpt.page.ref,limit:200,query:'NEEDLE_CSV'};
    };
    await bridge.run(binding,[msg('csv-preview','读取表格中段')],AbortSignal.timeout(30000));
    assert.match(toolJson(requests.at(-1)!.messages.findLast(message=>message.role==='tool')).text,/middle,NEEDLE_CSV/);
    const docFile=path.join(home,'native-scan.pdf');const pythonEnv=Object.fromEntries(['PATH','PATHEXT','SystemRoot','WINDIR','TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA','PYTHONNOUSERSITE','PYTHONDONTWRITEBYTECODE','PIP_CONFIG_FILE','PIP_NO_INDEX'].flatMap(key=>process.env[key]===undefined?[]:[[key,process.env[key]!]]));execFileSync(process.env.BOT_PYTHON!,['-c',"from pypdf import PdfWriter; import sys; w=PdfWriter(); w.add_blank_page(width=200,height=200); w.write(sys.argv[1])",docFile],{windowsHide:true,env:pythonEnv,timeout:30000,maxBuffer:1024*1024});
    const scan=await runtime.assets.save(binding.key,{kind:'file',name:'scan.pdf',mime:'application/pdf'},await (await import('node:fs/promises')).readFile(docFile));
    mediaCall={name:'media_analysis',args:{inputs:[scan.id]}};
    const docResult=await bridge.run(binding,[msg('ocr','读取扫描页')],AbortSignal.timeout(30000));assert.deepEqual(docResult.outputs,[{type:'text',text:'FINAL_ONLY'}]);
    assert.ok(requests.at(-1)!.messages.some(m=>m.role==='tool'&&m.content.some(b=>b.type==='image')),'scanned page pixels must reach the current chat model');
    const mediaRun=runtime.media.run.bind(runtime.media);let imageCalls=0;let imageEntered!:()=>void;let finishImage!:()=>void;
    const imageReady=new Promise<void>(resolve=>{imageEntered=resolve;});const imageFinish=new Promise<void>(resolve=>{finishImage=resolve;});
    try{
      runtime.media.run=async(scope,operation,_config,inputs,parameters,_signal,authorize,snapshot)=>{assert.equal(scope,binding.key);assert.equal(operation,'media_download');assert.deepEqual(inputs,[]);assert.equal(parameters.url,'https://example.com/original.png');assert.equal(typeof authorize,'function');assert.equal(snapshot,bridge.live.get(binding.sessionId)!.snapshot);return{assetIds:[asset.id]};};
      mediaCall={name:'media_download',args:{url:'https://example.com/original.png',deliver:true}};
      finalText=`已下载。\n\n![图片](asset://${asset.id})`;
      const downloaded=await bridge.run(binding,[msg('download-original','下载链接中的原图')],AbortSignal.timeout(30000));
      assert.deepEqual(downloaded.outputs,[{type:'text',text:'已下载。'},{type:'asset',assetId:asset.id}]);
      const videoAsset=await runtime.assets.save(binding.key,{kind:'video',name:'fixture.mp4',mime:'video/mp4'},Buffer.from('fixture-video'));
      runtime.media.run=async(_scope,operation,_config,inputs,parameters)=>{assert.equal(operation,'video_analyze');assert.deepEqual(inputs,[videoAsset.id]);assert.equal(parameters.question,'What happens?');return{text:'VIDEO_LINK_ROUTED',assetIds:[]};};
      mediaCall={name:'media_analysis',args:{inputs:[videoAsset.id],question:'What happens?'}};
      await bridge.run(binding,[msg('analyze-video-link','分析视频链接')],AbortSignal.timeout(30000));
      assert.ok(JSON.stringify(requests.at(-1)!.messages).includes('VIDEO_LINK_ROUTED'));
      runtime.media.run=async(_scope,operation,_config,inputs,parameters)=>{assert.equal(operation,'media_download');assert.deepEqual(inputs,[]);assert.equal(parameters.url,'https://b23.tv/test');return{assetIds:[]};};
      mediaCall={name:'media_download',args:{url:'https://b23.tv/test'}};
      await bridge.run(binding,[msg('download-video-link','只下载视频')],AbortSignal.timeout(30000));
      const post='SOCIAL_LINK_ROUTED'+'正文详情。'.repeat(700)+'未在预览中出现的段落'+'帖子后半部分。'.repeat(500)+'END_OF_POST';
      let socialReads=0;
      runtime.media.run=async(scope,operation,_config,_inputs,_parameters,_signal,authorize,snapshot)=>{assert.equal(scope,binding.key);assert.equal(operation,'social_read');assert.equal(typeof authorize,'function');assert.equal(snapshot,bridge.live.get(binding.sessionId)!.snapshot);authorize!();socialReads++;return{text:post,assetIds:[]};};
      mediaCall={name:'bot_read_social',args:{url:'https://www.xiaohongshu.com/explore/fixture'}};
      readExcerpt=options=>{
        const preview=toolJson(options.messages.findLast(message=>message.role==='tool'));
        assert.equal(preview.incomplete,true);assert.equal(preview.page.source,'bot_read_social');
        assert.equal(preview.page.totalChars,post.length);assert.match(preview.text,/SOCIAL_LINK_ROUTED/);assert.match(preview.tail,/END_OF_POST/);
        assert.doesNotMatch(requestText(options),/未在预览中出现的段落/);
        return{ref:preview.page.ref,offset:preview.page.nextOffset,limit:160,query:'段落'};
      };
      await bridge.run(binding,[msg('read-social-link','读取公开帖子')],AbortSignal.timeout(30000));
      const page=toolJson(requests.at(-1)!.messages.findLast(message=>message.role==='tool'));
      assert.match(page.text,/未在预览中出现的段落/);assert.equal(page.text,post.slice(page.offset,page.nextOffset));
      assert.equal(socialReads,1,'native continuation must read the cached original without fetching the post twice');
      await writeFile(path.join(path.dirname(resultPath),'media-links-result.json'),JSON.stringify({status:'PASS',checks:['image download dispatch and automatic delivery registration','image markdown removed from channel text','video URL analysis dispatch','video-only download dispatch','media and social tools carry host turn snapshots and execution authorization']}));

    }finally{runtime.media.run=mediaRun;}
    try{
      runtime.saveBot({...bots.bot('fixture'),trustedUsers:['alice']});
      runtime.media.run=async()=>({assetIds:[asset.id]});
      const copyPath=path.join(bridge.live.get(binding.sessionId)!.cwd,'renamed-generated-image.png');await writeFile(copyPath,pixels);
      mediaCall={name:'image_generation',args:{prompt:'Generate a single image'}};
      beforeFinal=async()=>{
        const parent=bridge.live.get(binding.sessionId)!.agent;
        assert.ok(requests.at(-1)!.messages.some(message=>message.role==='tool'&&message.content.some(block=>block.type==='image')),'generated image pixels must be returned to the model as native image input');
        assert.ok(JSON.stringify(ctx.tools.schemas(parent).find(tool=>tool.name==='image_generation')!.parameters).includes('"model"'),'the image tool must expose a per-request model parameter');
        const registered=toolJson(await execTool(ctx,{name:'bot_send_file',arguments:{path:copyPath,mime:'image/png'},callId:ToolCallId('generated-image-copy'),agent:parent,signal:AbortSignal.timeout(5000)}));
        assert.equal(registered.assetId,asset.id,'path registration must reuse the automatically registered image, even under a different filename');
        const repeated=toolJson(await execTool(ctx,{name:'bot_send_file',arguments:{path:copyPath},callId:ToolCallId('generated-image-copy-default-mime'),agent:parent,signal:AbortSignal.timeout(5000)}));
        assert.equal(repeated.assetId,asset.id,'omitting the MIME type must still reuse the image');
      };
      const single=await bridge.run(binding,[msg('single-image-delivery','生成一张图片并发给我')],AbortSignal.timeout(30000));
      assert.deepEqual(single.outputs,[{type:'text',text:'FINAL_ONLY'},{type:'asset',assetId:asset.id}],'automatic registration followed by path delivery must produce exactly one image');
      const different=Buffer.from(pixels);different[different.length-1]^=1;await writeFile(copyPath,different);
      const distinct=toolJson(await execTool(ctx,{name:'bot_send_file',arguments:{path:copyPath,append:true},callId:ToolCallId('distinct-file-same-size'),agent:bridge.live.get(binding.sessionId)!.agent,signal:AbortSignal.timeout(5000)}));
      assert.notEqual(distinct.assetId,asset.id,'different bytes with the same size must remain a separate attachment');
      assert.equal(bridge.live.get(binding.sessionId)!.assets.length,2);
    }finally{runtime.media.run=mediaRun;beforeFinal=undefined;runtime.saveBot({...bots.bot('fixture'),trustedUsers:[]});}
    // An edit may infer only one distinct image from this turn (including a quoted image).
    const reference={kind:'image' as const,name:'reference.png',mime:'image/png',handle:asset.id};
    const secondReference=await runtime.assets.save(binding.key,{kind:'image',name:'second-reference.png',mime:'image/png'},pixels);
    try{
      let generations=0;
      runtime.media.run=async(_scope,operation,_config,_inputs,parameters)=>{
        assert.equal(operation,'image_generate');assert.ok(!Object.hasOwn(parameters,'newVersion'));
        return{assetIds:[++generations===1?asset.id:secondReference.id]};
      };
      const args={prompt:'Paint a quiet landscape'};
      const images=await mediaSequence(msg('image-reuse','生成风景图，再按相同描述补一版，都发给我。'),'image_generation',
        {...args,deliver:false},{...args,n:1},{...args,newVersion:true});
      assert.equal(generations,2,'only the original request and explicit new version start generation');
      assert.deepEqual(images.values.map(value=>value.reused===true),[false,true,false]);
      assert.deepEqual(images.values.map(value=>value.assetIds),[[asset.id],[asset.id],[secondReference.id]]);
      assert.deepEqual(images.pixels,[1,0,1],'a duplicate generation must not repeat the same model image');
      assert.deepEqual(images.result.outputs,[{type:'text',text:'FINAL_ONLY'},{type:'asset',assetId:asset.id},{type:'asset',assetId:secondReference.id}]);
    }finally{runtime.media.run=mediaRun;}
    const inferred:string[][]=[];
    try{
      runtime.media.run=async(_scope,operation,_config,inputs)=>{assert.equal(operation,'image_edit');inferred.push(inputs);return{assetIds:[]};};
      mediaCall={name:'image_generation',args:{operation:'edit',prompt:'Edit the attached reference'}};
      await bridge.run(binding,[{...msg('infer-reference','edit'),attachments:[reference],quoted:{attachments:[reference]}}],AbortSignal.timeout(30000));
      assert.deepEqual(inferred,[[asset.id]]);
      mediaCall={name:'image_generation',args:{operation:'edit',prompt:'Edit the selected image'}};
      await bridge.run(binding,[{...msg('ambiguous-reference','edit'),attachments:[reference,{...reference,handle:secondReference.id}]}],AbortSignal.timeout(30000));
      assert.match(JSON.stringify(requests.at(-1)!.messages.filter(m=>m.role==='tool').at(-1)),/REFERENCE_IMAGE_AMBIGUOUS/);
      mediaCall={name:'image_generation',args:{operation:'edit',prompt:'Edit a missing reference'}};
      await bridge.run(binding,[msg('missing-reference','edit')],AbortSignal.timeout(30000));
      assert.match(JSON.stringify(requests.at(-1)!.messages.filter(m=>m.role==='tool').at(-1)),/REFERENCE_IMAGE_REQUIRED/);
      assert.deepEqual(inferred,[[asset.id]],'missing or ambiguous references must not start a media job');
    }finally{runtime.media.run=mediaRun;}
    runtime.media.run=async(_scope,operation,config,inputs)=>{assert.equal(config.media.image,undefined);assert.equal(operation,'image_edit');assert.deepEqual(inputs,[asset.id]);imageCalls++;if(imageCalls<=2)throw Error('IMAGE_PROVIDER_FAILED');imageEntered();await imageFinish;return{assetIds:[asset.id]};};
    try{
      // Any supplied reference image is an edit, even if the model omits or
      // mislabels the optional operation field as generate.
      mediaCall={name:'image_generation',args:{operation:'generate',prompt:'Use the real reference on the moon',inputs:[asset.id]}};
      const generated=await bridge.run(binding,[msg('image-skill','按参考图生成图片')],AbortSignal.timeout(30000));
      assert.equal(imageCalls,1);assert.deepEqual(generated.outputs,[{type:'text',text:'FINAL_ONLY'}]);
      const parent=bridge.live.get(binding.sessionId)!.agent;
      const retry=await execTool(ctx,{name:'image_generation',arguments:{operation:'edit',prompt:'Retry after failure',inputs:[asset.id]},callId:ToolCallId('retry-image'),agent:parent,signal:AbortSignal.timeout(5000)});assert.equal(retry.isError,true);assert.equal(imageCalls,2,'a failed attempt must not consume the turn image allowance');
      const recoveredPromise=execTool(ctx,{name:'image_generation',arguments:{operation:'edit',prompt:'Retry after failure',inputs:[asset.id]},callId:ToolCallId('recover-image'),agent:parent,signal:AbortSignal.timeout(5000)});
      await imageReady;const parallelPromise=execTool(ctx,{name:'image_generation',arguments:{operation:'edit',prompt:'Parallel edit',inputs:[asset.id]},callId:ToolCallId('parallel-image'),agent:parent,signal:AbortSignal.timeout(5000)});finishImage();const parallel=await parallelPromise;assert.equal(parallel.isError,false);assert.equal(imageCalls,4);
      const recovered=await recoveredPromise;assert.equal(recovered.isError,false,JSON.stringify(recovered));assert.equal(imageCalls,4);assert.deepEqual(bridge.live.get(binding.sessionId)!.assets,[{type:'asset',assetId:asset.id}]);
      const duplicate=await execTool(ctx,{name:'image_generation',arguments:{operation:'edit',prompt:'Another edit after success',inputs:[asset.id]},callId:ToolCallId('duplicate-image'),agent:parent,signal:AbortSignal.timeout(5000)});assert.equal(duplicate.isError,false);assert.equal(imageCalls,5);
      let failedCalls=0;runtime.media.run=async()=>{failedCalls++;throw Error('IMAGE_PROVIDER_FAILED');};
      for(let attempt=0;attempt<5;attempt++){
        const failure=await execTool(ctx,{name:'image_generation',arguments:{prompt:'Consistently failing image'},callId:ToolCallId(`bounded-image-retry-${attempt}`),agent:parent,signal:AbortSignal.timeout(5000)});
        assert.equal(failure.isError,true);if(attempt===4)assert.match(JSON.stringify(failure),/IMAGE_RETRY_LIMIT/);
      }
      assert.equal(failedCalls,4,'the initial image call allows at most three model-directed retries');
      const settings=bots.bot('fixture').settings!;updateSettings({media:{...settings.media,image:{enabled:false}}});
      const disabled=await execTool(ctx,{name:'image_generation',arguments:{prompt:'disabled'},callId:ToolCallId('disabled-image'),agent:parent,signal:AbortSignal.timeout(5000)});assert.equal(disabled.isError,true);assert.equal(imageCalls,5);
      const disabledLoad=await execTool(ctx,{name:'bot_tools',arguments:{names:['image_generation']},callId:ToolCallId('load-disabled-image'),agent:parent,signal:AbortSignal.timeout(5000)});assert.equal(disabledLoad.isError,true);assert.match(JSON.stringify(disabledLoad),/TOOL_NOT_AVAILABLE/);assert.equal(imageCalls,5);
    }finally{finishImage();runtime.media.run=mediaRun;}
    const audio=await runtime.assets.save(binding.key,{kind:'audio',name:'voice.wav',mime:'audio/wav'},Buffer.from('fixture'));
    const audioQuestions:unknown[]=[];
    runtime.media.run=async(_scope,operation,config,inputs,parameters)=>{assert.equal(operation,'transcribe');assert.deepEqual(inputs,[audio.id]);assert.equal(config.model?.model,'first');audioQuestions.push(parameters.question);return{text:'SCRIPT_TRANSCRIPT_'+audioQuestions.length,coverage:'AUDIO_MODEL_ANALYSIS',assetIds:[]};};
    try{
      const transcription={inputs:[audio.id],question:'转写'};
      const analysis=await mediaSequence(msg('analysis','分析最近语音'),'media_analysis',transcription,transcription);
      assert.deepEqual(audioQuestions,['转写']);
      assert.equal(analysis.values[0].text,'SCRIPT_TRANSCRIPT_1');assert.equal(analysis.values[1].reused,true);
      assert.equal((requestText(requests.at(-1)!).match(/SCRIPT_TRANSCRIPT_1/g)??[]).length,1);
      const clip={kind:'audio' as const,name:'voice.wav',mime:'audio/wav',handle:audio.id,transcript:'PLATFORM_TRANSCRIPT_FIXTURE'};
      const question={inputs:[audio.id],question:'说话的语气如何？'};
      const supplied=await mediaSequence({...msg('provided-transcript','转写并分析语气、背景音。'),attachments:[clip],quoted:{attachments:[clip]}},
        'media_analysis',transcription,question,question,{inputs:[audio.id],question:'有哪些背景音？'});
      assert.deepEqual(audioQuestions,['转写',question.question,'有哪些背景音？'],'an existing transcript or repeated question cannot start another analysis, while different questions must');
      assert.deepEqual(supplied.values.map(value=>value.reused===true),[true,false,true,false]);
      assert.equal(supplied.values[1].text,'SCRIPT_TRANSCRIPT_2');assert.equal(supplied.values[3].text,'SCRIPT_TRANSCRIPT_3');
      assert.equal((requestText(requests.at(-1)!).match(/PLATFORM_TRANSCRIPT_FIXTURE/g)??[]).length,1);
      const settings=bots.bot('fixture').settings!;
      const {personaPrompt,...draft}=personas.config('default');await writeFile(path.join(personas.personaDirectory('default'),'config.json'),JSON.stringify({...draft,skills:['image-generation']}));await runtime.applyPersonaFiles('default');
      assert.deepEqual(bots.bot('fixture').settings,settings,'applying persona files must preserve the independent bot settings');updateSettings({skills:['image-generation']});
      const revokedCalls=[{name:'media_analysis',arguments:{inputs:[audio.id]}},{name:'media_analysis',arguments:question},
        {name:'media_transform',arguments:{operation:'image_convert',inputs:[asset.id]}},{name:'skill',arguments:{name:'media-analysis'}}];
      for(const [index,call] of revokedCalls.entries()){
        const denied=await execTool(ctx,{...call,callId:ToolCallId(`revoked-${call.name}-${index}`),agent:bridge.live.get(binding.sessionId)!.agent,signal:AbortSignal.timeout(5000)});
        assert.equal(denied.isError,true);
      }
      assert.equal(audioQuestions.length,3);
    }finally{runtime.media.run=mediaRun;}
    const webChecks:string[]=[];
    if(process.env.BOT_TEST_WEB_TOOLS_SOURCE){
      const settings=bots.bot('fixture').settings!;updateSettings({tools:[...settings.tools,'web_search','web_fetch']});
      mediaCall={name:'web_fetch',args:{url:'https://example.com/'}};
      await bridge.run(binding,[msg('web-page','读取公开测试页面')],AbortSignal.timeout(45000));
      const parent=bridge.live.get(binding.sessionId)!.agent;const schemas=ctx.tools.schemas(parent).map(t=>t.name);assert.ok(schemas.includes('web_fetch'));assert.ok(schemas.includes('web_search'));assert.ok(!schemas.includes(shell));assert.equal(ctx.permissionPresets.current(parent.session),'read-only');
      const page=requests.at(-1)!.messages.filter(m=>m.role==='tool'&&m.toolCallId?.startsWith('media-')).at(-1)!;assert.ok(page.role==='tool');assert.equal(page.isError,false,JSON.stringify(page));assert.ok(JSON.stringify(page.content).includes('Example Domain'));
      const search=await execTool(ctx,{name:'web_search',arguments:{queries:['DeepSeek Harness official']},callId:ToolCallId('missing-search-key'),agent:parent,signal:AbortSignal.timeout(10000)});assert.equal(search.isError,true,'without search credentials this must not claim search success');
      updateSettings({tools:bots.bot('fixture').settings!.tools.filter(t=>!['web_search','web_fetch'].includes(t))});
      const revoked=await execTool(ctx,{name:'web_fetch',arguments:{url:'https://example.com/'},callId:ToolCallId('revoked-web'),agent:parent,signal:AbortSignal.timeout(5000)});assert.equal(revoked.isError,true);
      webChecks.push('installed dsh-web-tools exposes native web tools to ordinary bot session','actual public page fetch returns Example Domain without host access','missing search key remains explicit error','web permission revocation denies later calls');
    }
    const featureChecks:string[]=['native first step exposes only bot_tools and defers requested schemas and guidance until the next step','tool loading resets each turn and is independent between parent and child agents','disabled or unauthorized tools cannot be loaded and keep their execution guards','channel prompts omit Web GUI delivery, present and Harness source orientation','user messages retain original text without platform source IDs and preference sources are resolved by the host','native pre-tool assistant bodies are delivered in order before tool execution while the final ending and artifact remain unduplicated','consumers without staged callbacks receive all completed assistant bodies','failed attempts, reasoning, raw tool output and child bodies do not enter staged delivery','rejected staged delivery stops the business tool and model continuation'];
    featureChecks.push('native shell logs and worker CSV text support excerpt search without replay',
      'twenty ordinary conversation turns preserve stable memory and all three declaration modes restore the minimal active set',
      'priced usage triggers optional early native compaction and retains the recent tail');
    featureChecks.push('native batch discovery includes the authorized image skill and service contract without a separate skill call',
      'same-turn image generation reuses a completed request and newVersion generates an additional result',
      'quoted and analyzed images reuse visible pixels while a new turn can request them again',
      'provided transcripts and repeated audio questions avoid another dispatch while new questions run independently',
      'native in-history requests append memory only on change and one clock notice on the first step of each turn',
      'short ordinary turns use high by default, then explicit low, then high again with the same route and retained history',
      'native continuation reads a Chinese passage missing from the social post preview without a second fetch');
    runtime.saveBot({...bots.bot('fixture'),trustedUsers:['alice']});
    await runtime.switchPersona(scope,'sakura');await bridge.run(sessions.binding(scope),[msg('session-persona','仅本会话人格覆盖')],AbortSignal.timeout(30000));
    assert.equal(bots.bot('fixture').configId,'default');assert.equal(requests.at(-1)!.model,'first');assert.equal(bridge.live.get(binding.sessionId)!.snapshot.config.id,'sakura');
    await runtime.setModel(scope,{provider:'bot-fixture',model:'second'});await bridge.run(sessions.binding(scope),[msg('session-model','仅本会话模型覆盖')],AbortSignal.timeout(30000));assert.equal(requests.at(-1)!.model,'second');
    const newBinding=await runtime.newSession(scope);assert.notEqual(newBinding.sessionId,binding.sessionId);assert.equal(newBinding.personaId,'sakura');assert.equal(newBinding.modelOverride?.model,'second');
    await bridge.run(newBinding,[msg('override-new','新会话保留覆盖配置')],AbortSignal.timeout(30000));assert.equal(requests.at(-1)!.model,'second');assert.ok(!JSON.stringify(requests.at(-1)!.messages).includes('仅本会话模型覆盖'));assert.doesNotMatch(requestText(requests.at(-1)!),/\[sourceId=/);
    const newSessionCwd=sessionWorkingDirectory(bots.bot('fixture'),newBinding.key,newBinding.sessionId,home);assert.notEqual(newSessionCwd,customCwd);assert.equal(ctx.workingDirectory.get(bridge.live.get(newBinding.sessionId)!.agent.session),await realpath(newSessionCwd));await assert.rejects(readFile(path.join(newSessionCwd,'workspace-proof.txt')),{code:'ENOENT'});assert.equal(await readFile(path.join(customCwd,'workspace-proof.txt'),'utf8'),'CUSTOM_WORKSPACE_PROOF');
    await runtime.setModel(scope,null);await bridge.run(sessions.binding(scope),[msg('model-reset','恢复机器人默认模型')],AbortSignal.timeout(30000));assert.equal(requests.at(-1)!.model,'first');assert.equal(personas.config('sakura').model?.model,'second');
    featureChecks.push('per-session persona changes preserve the independent bot model','new native session retains persona/model overrides and resets turn history','model reset uses the bot default instead of the persona model');
    updateSettings({model:{provider:'bot-fixture',model:'second'}});

    const active=bridge.live.get(newBinding.sessionId)!.agent;const compactBefore=compactions;
    const compactResult=await runtime.compactSession(scope);assert.equal(typeof compactResult,'string');assert.equal(compactions,compactBefore+1,'manual compact must call native compaction exactly once');assert.ok(active.session.snapshotEvents().some(e=>e.type==='compaction/end'));
    featureChecks.push('manual compact dispatches native Harness command and persists summary');
    const dynamicName='native-proof';const skillFiles=(version:string)=>[{path:'SKILL.md',content:`---\nname: ${dynamicName}\ndescription: Native fixture skill\n---\nRead scripts/proof.py from the returned resourceBase.\n${version}\n`},{path:'scripts/proof.py',content:"import os\nfrom pathlib import Path\nimport helper\nprint(helper.PROOF)\nprint('BYTECODE_ENV=' + os.environ.get('PYTHONDONTWRITEBYTECODE', 'unset'))\nPath(helper.PROOF + '.txt').write_text(helper.PROOF, encoding='utf-8')\n"},{path:'scripts/helper.py',content:`PROOF = '${version}'\n`}];
    const publishSkill=async(version:string)=>{const current=personas.config('sakura'),published=await runtime.saveConfig(bridge.skillFiles.stageFiles(current,dynamicName,skillFiles(version)),current.revision),settings=bots.bot('fixture').settings!;updateSettings({skills:[...new Set([...settings.skills,dynamicName])],skillVersions:{...settings.skillVersions,[dynamicName]:published.skillVersions[dynamicName]}});return published;};
    const v1=await publishSkill('DYNAMIC_V1');
    await bridge.run(sessions.binding(scope),[msg('skill-v1','使用新技能')],AbortSignal.timeout(30000));
    const readSkill=async(target:typeof active,tag:string)=>execTool(ctx,{name:'skill',arguments:{name:dynamicName},callId:ToolCallId(tag),agent:target,signal:AbortSignal.timeout(5000)});
    const firstSkill=await readSkill(active,'dynamic-v1');assert.equal(firstSkill.isError,false,JSON.stringify(firstSkill));assert.ok(JSON.stringify(firstSkill).includes('DYNAMIC_V1'));assert.ok(JSON.stringify(firstSkill).includes(v1.skillVersions[dynamicName]));
    const v1Resources=bridge.skillFiles.snapshot(v1)[dynamicName].resourceBase.path;
    const pythonCommand=[process.env.BOT_PYTHON!,path.join(v1Resources,'scripts','proof.py')].map(shellLiteral).join(' ');
    const runPython=shell==='pwsh'?'& '+pythonCommand:pythonCommand;
    // Deliberately omit -B: shell initialization itself must protect the immutable resource tree.
    const executedSkill=await execTool(ctx,{name:shell,arguments:{command:runPython},callId:ToolCallId('dynamic-parent-python-import'),agent:active,signal:AbortSignal.timeout(15000)});assert.equal(executedSkill.isError,false,JSON.stringify(executedSkill));assert.ok(JSON.stringify(executedSkill).includes('DYNAMIC_V1'));assert.ok(JSON.stringify(executedSkill).includes('BYTECODE_ENV=1'));
    assert.deepEqual((await readdir(path.join(v1Resources,'scripts'))).sort(),['helper.py','proof.py']);assert.equal(await readFile(path.join(newSessionCwd,'DYNAMIC_V1.txt'),'utf8'),'DYNAMIC_V1');await assert.rejects(readFile(path.join(customCwd,'DYNAMIC_V1.txt')),{code:'ENOENT'});assert.doesNotThrow(()=>bridge.skillFiles.snapshot(v1));
    const frozenChild=await ctx.agents.create({sessionId:('skills-'+newBinding.sessionId) as any,meta:{parentSession:active.id,origin:'subagent'},agentOptions:{provider:'bot-fixture',model:'second'}});
    assert.equal(ctx.workingDirectory.get(frozenChild.agent.session),await realpath(newSessionCwd));
    // A child owns a distinct native shell and must not inherit the parent's initialization marker.
    mediaCall={name:shell,args:{command:runPython}};frozenChild.agent.followup({id:MessageId('dynamic-child-python-input'),role:'user',content:[{type:'text',text:'在当前工作目录运行固定版本技能脚本，验证同目录 helper 导入'}],source:{kind:'user'}});await frozenChild.agent.whenIdle();
    const childPythonTool=requests.filter(r=>r.sessionId===frozenChild.agent.id).at(-1)!.messages.filter(m=>m.role==='tool').at(-1)!;assert.equal(childPythonTool.role,'tool');assert.equal(childPythonTool.isError,false,JSON.stringify(childPythonTool));assert.ok(JSON.stringify(childPythonTool).includes('BYTECODE_ENV=1'));assert.ok(JSON.stringify(childPythonTool).includes('DYNAMIC_V1'));
    assert.deepEqual((await readdir(path.join(v1Resources,'scripts'))).sort(),['helper.py','proof.py']);assert.doesNotThrow(()=>bridge.skillFiles.snapshot(v1));
    beforeTool=async()=>{await publishSkill('DYNAMIC_V2');};mediaCall={name:'skill',args:{name:dynamicName}};
    await bridge.run(sessions.binding(scope),[msg('publish-v2-inflight','本轮内发布下一版技能')],AbortSignal.timeout(30000));
    const toolMessage=requests.at(-1)!.messages.filter(m=>m.role==='tool').at(-1)!;assert.ok(JSON.stringify(toolMessage).includes('DYNAMIC_V1'),'in-flight skill read must keep V1');assert.ok(!JSON.stringify(toolMessage).includes('DYNAMIC_V2'));
    await bridge.run(sessions.binding(scope),[msg('skill-v2','下一轮技能刷新')],AbortSignal.timeout(30000));const secondSkill=await readSkill(active,'dynamic-v2');assert.equal(secondSkill.isError,false);assert.ok(JSON.stringify(secondSkill).includes('DYNAMIC_V2'));assert.ok(!JSON.stringify(secondSkill).includes('DYNAMIC_V1'));
    const childSkill=await readSkill(frozenChild.agent,'dynamic-child-v1');assert.equal(childSkill.isError,false,JSON.stringify(childSkill));assert.ok(JSON.stringify(childSkill).includes('DYNAMIC_V1'));assert.ok(!JSON.stringify(childSkill).includes('DYNAMIC_V2'));await frozenChild.dispose();
    featureChecks.push('new dynamic skill publishes resource directory and becomes readable next turn','dynamic skill stays frozen within an in-flight model/tool turn','parent refreshes dynamic skill next turn while child keeps original version','native parent and independent child Python imports create no bytecode inside immutable skill resources','skill execution writes output to working directory and next-turn release integrity remains valid');

    const privileged=ctx.tools.schemas(active).map(t=>t.name);assert.ok(privileged.includes('bot_stats'));assert.ok(privileged.includes('bot_evolve'));
    const stats=await execTool(ctx,{name:'bot_stats',arguments:{range:'all'},callId:ToolCallId('trusted-stats'),agent:active,signal:AbortSignal.timeout(5000)});assert.equal(stats.isError,false,JSON.stringify(stats));const totals=bridge.extensions.stats!.query({range:'all'});assert.ok(totals.summary.calls>0);assert.ok(totals.summary.knownTokens>0);assert.ok(totals.models.some(m=>m.kind==='compaction'&&m.calls>0));assert.ok(totals.models.some(m=>m.kind==='subagent'&&m.calls>0));
    const evo=await execTool(ctx,{name:'bot_evolve',arguments:{action:'status'},callId:ToolCallId('trusted-evolve'),agent:active,signal:AbortSignal.timeout(5000)});assert.equal(evo.isError,false,JSON.stringify(evo));
    updateSettings({allowHostTools:false});
    await bridge.run(sessions.binding(scope),[msg('model-without-host','查看会话模型管理能力')],AbortSignal.timeout(30000));const noHostTools=ctx.tools.schemas(active).map(t=>t.name);assert.ok(noHostTools.includes('bot_model'),'trusted model management remains available without host tool permission');assert.ok(!noHostTools.includes(shell));assert.ok(!noHostTools.includes('bot_evolve'));
    const listedModels=await execTool(ctx,{name:'bot_model',arguments:{action:'list'},callId:ToolCallId('trusted-model-list'),agent:active,signal:AbortSignal.timeout(5000)});assert.equal(listedModels.isError,false,JSON.stringify(listedModels));assert.ok(JSON.stringify(listedModels).includes('bot-fixture'));assert.doesNotMatch(JSON.stringify(listedModels),/contextWindow|systemPromptUpdate|toolUpdate/,'route cache diagnostics stay out of the chat model tool result');
    const modelFrozenChild=await ctx.agents.create({sessionId:('model-'+newBinding.sessionId) as any,meta:{parentSession:active.id,origin:'subagent'},agentOptions:{provider:'bot-fixture',model:'second'}});
    for(const name of ['bot_session','bot_persona','bot_skills','bot_schedule','bot_proactive','bot_image_control'])assert.ok(noHostTools.includes(name),`${name} must not require host permission`);
    mediaCall={name:'bot_schedule',args:{action:'create',prompt:'每天说晚安',dailyAt:'00:00',timezone:'Asia/Shanghai'}};
    await bridge.run(sessions.binding(scope),[msg('schedule-tool','每天零点主动说晚安')],AbortSignal.timeout(30000));
    const scheduled=runtime.automation.listJobs().find(job=>job.scopeKey===sessions.binding(scope).key)!;assert.ok(scheduled);assert.equal(scheduled.dailyAt,'00:00');assert.ok(scheduled.nextAt);
    const scheduledList=toolJson(await execTool(ctx,{name:'bot_schedule',arguments:{action:'list'},callId:ToolCallId('schedule-list'),agent:active,signal:AbortSignal.timeout(5000)}));assert.ok(scheduledList.jobs.some((job:any)=>job.jobId===scheduled.id));noHostPaths(scheduledList);
    mediaCall={name:'bot_proactive',args:{action:'on'}};await bridge.run(sessions.binding(scope),[msg('proactive-tool','开启每日主动会话')],AbortSignal.timeout(30000));
    assert.equal(runtime.automation.listProactive().find(item=>item.scopeKey===sessions.binding(scope).key)?.enabled,true);
    await execTool(ctx,{name:'bot_schedule',arguments:{action:'delete',jobId:scheduled.id},callId:ToolCallId('schedule-delete'),agent:active,signal:AbortSignal.timeout(5000)});
    await execTool(ctx,{name:'bot_proactive',arguments:{action:'off'},callId:ToolCallId('proactive-off'),agent:active,signal:AbortSignal.timeout(5000)});
    featureChecks.push('native chat exposes and invokes persistent daily scheduling and proactive tools without host permission');
    const listedPersonas=toolJson(await execTool(ctx,{name:'bot_persona',arguments:{action:'list'},callId:ToolCallId('trusted-persona-list'),agent:active,signal:AbortSignal.timeout(5000)}));assert.ok(listedPersonas.personas.some((item:any)=>item.id==='default'));assert.ok(listedPersonas.personas.some((item:any)=>item.id==='sakura'&&item.current));assert.doesNotMatch(JSON.stringify(listedPersonas),/"(?:currentPersonaId|sessionId|revision)":/);noHostPaths(listedPersonas);
    const listedSkills=toolJson(await execTool(ctx,{name:'bot_skills',arguments:{action:'list'},callId:ToolCallId('trusted-skills-list'),agent:active,signal:AbortSignal.timeout(5000)}));assert.ok(listedSkills.skills.some((item:any)=>item.name===dynamicName&&item.enabled));assert.ok(listedSkills.skills.every((item:any)=>typeof item.description==='string'&&typeof item.available==='boolean'));assert.doesNotMatch(JSON.stringify(listedSkills),/"(?:personaId|revision|version)":/);noHostPaths(listedSkills);
    const actionCountBeforeChild=actions.sessionActions().length;
    for(const call of [
      {name:'bot_session',arguments:{action:'new'}},{name:'bot_session',arguments:{action:'compact'}},{name:'bot_session',arguments:{action:'resume',sessionId:newBinding.sessionId}},
      {name:'bot_persona',arguments:{action:'set',personaId:'default'}},{name:'bot_skills',arguments:{action:'disable',name:dynamicName}},{name:'bot_skills',arguments:{action:'enable',name:'media-analysis'}},
      {name:'bot_model',arguments:{action:'set',provider:'bot-fixture',model:'first'}},{name:'bot_model',arguments:{action:'reset'}},
      {name:'bot_image_control',arguments:{action:'set',protocol:'comfyui'}},{name:'bot_image_control',arguments:{action:'reset'}},
      {name:'bot_schedule',arguments:{action:'create',prompt:'child must not schedule',delayMs:1000}},{name:'bot_proactive',arguments:{action:'on'}},
    ]){const denied=await execTool(ctx,{...call,callId:ToolCallId('child-mutation-'+call.name+'-'+call.arguments.action),agent:modelFrozenChild.agent,signal:AbortSignal.timeout(5000)});assert.equal(denied.isError,true,JSON.stringify(call));assert.match(JSON.stringify(denied),/MAIN_AGENT_REQUIRED/,'child mutation must be rejected by the main-agent gate, not by missing inbox state');}
    assert.equal(actions.sessionActions().length,actionCountBeforeChild,'rejected child mutations must not create queued work');
    for(const call of [{name:'bot_session',arguments:{action:'status'}},{name:'bot_session',arguments:{action:'list'}},{name:'bot_model',arguments:{action:'list'}},{name:'bot_image_control',arguments:{action:'list'}},{name:'bot_persona',arguments:{action:'list'}},{name:'bot_skills',arguments:{action:'list'}}]){const result=toolJson(await execTool(ctx,{...call,callId:ToolCallId('child-query-'+call.name+'-'+call.arguments.action),agent:modelFrozenChild.agent,signal:AbortSignal.timeout(5000)}));assert.equal(result.action,call.arguments.action);noHostPaths(result);}
    const requestedModel={provider:'bot-fixture-history',model:'first'};
    const switchInput=msg('natural-model-switch','用 default 人格和 bot-fixture-history 的 first 模型回答：你叫什么？');
    const beforeSwitch=active.session.snapshotEvents().length,beforeModelSwitch=requests.length,beforeNewProvider=inHistoryRequests.length;
    mediaCall={name:'bot_persona',args:{action:'set',personaId:'default'}};
    beforeTool=async()=>{mediaCall={name:'bot_model',args:{action:'set',...requestedModel}};};
    const switched=await bridge.run(sessions.binding(scope),[switchInput],AbortSignal.timeout(30000));
    const switchEvents=active.session.snapshotEvents().slice(beforeSwitch);
    assert.equal(switchEvents.filter(event=>event.type==='turn/start').length,1);
    assert.equal(switchEvents.filter(event=>event.type==='user/message'&&event.data.source.kind==='user').length,1);
    const oldRoute=requests.slice(beforeModelSwitch).filter(r=>r.sessionId===active.id);
    assert.match(systemTexts(oldRoute[0]).join('\n'),/PERSONA_B_FILE/);
    assert.match(systemTexts(oldRoute.at(-1)!).join('\n'),/PERSONA_A/,'the persona must reach the next model step even before changing providers');
    const [newRoute]=inHistoryRequests.slice(beforeNewProvider);
    assert.ok(newRoute);assert.equal(newRoute.sessionId,active.id);assert.equal(newRoute.provider,requestedModel.provider);assert.equal(newRoute.model,requestedModel.model);
    assert.match(systemTexts(newRoute).join('\n'),/PERSONA_A/);assert.ok(requestText(newRoute).includes(switchInput.text));
    const switchResult=toolJson(newRoute.messages.findLast(message=>message.role==='tool'));
    assert.equal(switchResult.effective,'current');assert.deepEqual(switchResult.currentTurnModel,requestedModel);assert.deepEqual(switchResult.nextTurnModel,requestedModel);
    assert.equal(switched.snapshot.personaId,'default');assert.deepEqual(switched.outputs,[{type:'text',text:'HISTORY_FIXTURE_DONE'}]);
    assert.equal(personas.config('sakura').model?.model,'second');
    const continued=await bridge.run(sessions.binding(scope),[msg('model-next-turn','现在用切换后的模型继续')],AbortSignal.timeout(30000));assert.deepEqual(continued.snapshot.config.model,requestedModel);assert.equal(continued.snapshot.personaId,'default');assert.equal(inHistoryRequests.length,beforeNewProvider+2);
    modelFrozenChild.agent.followup({id:MessageId('frozen-model-child'),role:'user',content:[{type:'text',text:'父会话切换模型后子任务保持自己的冻结模型'}],source:{kind:'user'}});await modelFrozenChild.agent.whenIdle();assert.equal(requests.filter(r=>r.sessionId===modelFrozenChild.agent.id).at(-1)!.model,'second');await modelFrozenChild.dispose();
    await runtime.setModel(scope,{provider:'bot-fixture',model:'first'});
    const imageControlScope={...scope,channelId:'image-control'},imageControlBinding=sessions.binding(imageControlScope),imageMediaBefore=bots.bot('fixture').settings!.media;
    const imageControlWorkflow=path.join(customCwd,'image-control-workflow.json');
    const controlImageSettings=imageServiceSettingsSchema.parse({...runtime.media.imageSettings(),comfyUiWorkflowPath:imageControlWorkflow});
    const imageControlSnapshot=()=>freezeTurn(runtime.effectiveConfig(sessions.binding(imageControlScope)),bots.bot('fixture'),imageControlScope,[],undefined,'zh',controlImageSettings);
    const imageControlMessage=(id:string,text:string)=>({...msg(id,text),scope:imageControlScope});
    const readImageContract=async(callId:string)=>{
      const result=await execTool(ctx,{name:'skill',arguments:{name:'image-generation'},callId:ToolCallId(callId),agent:bridge.live.get(imageControlBinding.sessionId)!.agent,signal:AbortSignal.timeout(5000)});
      assert.equal(result.isError,false,JSON.stringify(result));const text=result.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('\n');
      const match=/Selected image service contract: (\{.*\})\. Use only these reported capabilities/.exec(text);assert.ok(match);return JSON.parse(match[1]);
    };
    const originalWorker=runtime.media.worker.run;
    try{
      updateSettings({media:{...imageMediaBefore,image:{enabled:true,protocol:'openai'}}});
      await writeFile(imageControlWorkflow,JSON.stringify({'1':{class_type:'UNETLoader',inputs:{unet_name:'krea-2-turbo.safetensors'}},'2':{class_type:'KSampler',inputs:{model:['1',0],latent_image:['6',0]}},'3':{class_type:'VAEDecode',inputs:{samples:['2',0]}},'4':{class_type:'SaveImage',inputs:{images:['3',0]}},'5':{class_type:'LoadImage',inputs:{image:'reference.png'}},'6':{class_type:'VAEEncode',inputs:{pixels:['5',0]}}}));
      const source=await runtime.assets.save(imageControlBinding.key,{kind:'image',name:'quoted-reference.png',mime:'image/png'},pixels);
      const imageJobs:Array<{operation:string;protocol:unknown;workflow:unknown;inputs:string[]}>=[];
      runtime.media.worker.run=async job=>{
        assert.equal(job.scope,imageControlBinding.key);
        imageJobs.push({operation:job.operation,protocol:job.endpoint?.protocol,workflow:job.endpoint?.workflowPath,inputs:job.inputs.map(input=>input.path)});
        const file=path.join(job.output,'result.png');await writeFile(file,pixels);
        return{assets:[{path:file,kind:'image',mime:'image/png',name:'result.png'}]};
      };
      const beforeImageSwitch=requests.length;mediaCall={name:'bot_image_control',args:{action:'set',protocol:'comfyui'}};
      beforeTool=async()=>{mediaCall={name:'image_generation',args:{operation:'edit',prompt:'Make the scene nighttime'}};};
      const edited=await bridge.run(imageControlBinding,[{...imageControlMessage('natural-image-switch','用 ComfyUI 把我引用的图片改成夜景'),quoted:{attachments:[{kind:'image',handle:source.id,name:source.name,mime:source.mime}]}}],AbortSignal.timeout(30000),{snapshot:imageControlSnapshot()});
      const imageRequests=requests.slice(beforeImageSwitch).filter(request=>request.sessionId===imageControlBinding.sessionId);
      assert.match(imageRequests[0].tools!.find(tool=>tool.name==='bot_tools')!.description,/bot_image_control/,'image control must be discoverable before loading');
      assert.ok(imageRequests.some(request=>request.tools?.some(tool=>tool.name==='bot_image_control')),'loaded image control must enter the native model schema');
      const result=toolJson(imageRequests.at(-1)!.messages.findLast(message=>message.role==='tool'&&message.content.some(block=>block.type==='text'&&block.text.includes('"currentTurnProtocol":'))));
      assert.equal(result.currentTurnProtocol,'comfyui');assert.equal(result.nextTurnProtocol,'comfyui');assert.equal(result.effective,'current');assert.equal(result.sessionId,undefined);noHostPaths(result);
      assert.equal(result.capabilities.protocol,'comfyui');assert.deepEqual(result.capabilities.workflowModel,{family:'krea2',variant:'turbo',checkpoints:['krea-2-turbo.safetensors']});
      assert.deepEqual(await readImageContract('image-control-current-contract'),result.capabilities);
      assert.deepEqual(imageJobs,[{operation:'image_edit',protocol:'comfyui',workflow:imageControlWorkflow,inputs:[source.path]}]);
      assert.equal(edited.outputs.filter(output=>output.type==='asset').length,1);
      mediaCall={name:'image_generation',args:{prompt:'Draw the moon'}};
      await bridge.run(sessions.binding(imageControlScope),[imageControlMessage('image-control-next','画一轮月亮')],AbortSignal.timeout(30000),{snapshot:imageControlSnapshot()});
      assert.equal(imageJobs.length,2);assert.deepEqual(imageJobs[1],{operation:'image_generate',protocol:'comfyui',workflow:imageControlWorkflow,inputs:[]});
      featureChecks.push('native image selection updates the capability contract and dispatches an edit of the quoted attachment to the selected workflow in the same turn','subsequent image requests keep the saved service');
    }finally{runtime.media.worker.run=originalWorker;await bridge.dispose(imageControlBinding.sessionId);updateSettings({media:imageMediaBefore});await rm(imageControlWorkflow,{force:true});}
    updateSettings({allowHostTools:true});await bridge.run(sessions.binding(scope),[msg('reenable-host','重新启用本机工具后继续当前会话')],AbortSignal.timeout(30000));
    const reopenedShell=await execTool(ctx,{name:shell,arguments:{command:shellOutput('SHELL_AFTER_PERMISSION_REENABLE')},callId:ToolCallId('reopened-shell'),agent:active,signal:AbortSignal.timeout(15000)});assert.equal(reopenedShell.isError,false,JSON.stringify(reopenedShell));assert.ok(JSON.stringify(reopenedShell).includes('SHELL_AFTER_PERMISSION_REENABLE'));assert.equal(ctx.permissionPresets.current(active.session),'danger-full-access');
    featureChecks.push('trusted bot_model schema and catalog remain available with host tools disabled','a single native turn switches persona and model provider and delivers the new provider’s reply','following native turn retains the session choices without changing the model of an existing child','ordinary users can query basic native session and skills tools but cannot change shared skills','trusted persona and skill catalogs work without host permission and never expose resource paths','child agents can query management tools but every session/persona/skills/model mutation is rejected before queuing');
    const failedPhoto={...msg('fixture-failed-photo','请根据我上传的参考照片生成一张新图片'),timestamp:Date.now()-1000};inbox.accept(failedPhoto);inbox.mark(newBinding.key,[failedPhoto.id],'failed');failures.saveFailure(`native-photo-failure:${newBinding.sessionId}`,{sessionId:newBinding.sessionId,scope:newBinding.key,state:'failed',stage:'attachments',sourceIds:[failedPhoto.id],at:Date.now()-1000,code:'ATTACHMENT_DOWNLOAD_FAILED'});
    await bridge.run(sessions.binding(scope),[msg('failed-photo-followup','为什么刚才的图片还没有生成')],AbortSignal.timeout(30000));const failureContext=JSON.stringify(requests.at(-1)!.messages);assert.ok(failureContext.includes('Host-recorded prior failure or delivery status'),'subsequent native request must receive durable host failure context');assert.ok(failureContext.includes('no new image was generated'),'failure context must not imply that an image was generated');assert.ok(failureContext.includes(failedPhoto.text),'failure context includes the actual failed user request');
    featureChecks.push('current user photo attachment admits native image pixels alongside its exact host asset reference','production PiAiAdapter passes exact encoded image bytes to a local provider callback without remote calls',`existing session releases persistent terminals on permission downgrade and ${shellLabel} works after permission reenable`,'later followup receives host-recorded attachment failure and explicitly knows no new image was generated');
    const groupScope={...scope,kind:'group' as const,channelId:'fixture-room'};const groupBinding=sessions.binding(groupScope);await bridge.run(groupBinding,[{...msg('group-features','群聊隔离'),scope:groupScope}],AbortSignal.timeout(30000));const groupAgent=bridge.live.get(groupBinding.sessionId)!.agent;
    for(const name of ['bot_stats','bot_evolve','bot_model','bot_persona','bot_image_control']){assert.ok(!ctx.tools.schemas(groupAgent).some(t=>t.name===name),`${name} must be hidden for groups`);const result=await execTool(ctx,{name,arguments:name==='bot_stats'?{range:'all'}:{action:name==='bot_evolve'?'status':'list'},callId:ToolCallId('group-'+name),agent:groupAgent,signal:AbortSignal.timeout(5000)});assert.equal(result.isError,true);}
    runtime.saveBot({...bots.bot('fixture'),trustedUsers:[]});
    for(const name of ['bot_stats','bot_evolve','bot_model','bot_persona','bot_image_control']){const result=await execTool(ctx,{name,arguments:name==='bot_stats'?{range:'all'}:{action:name==='bot_evolve'?'status':'list'},callId:ToolCallId('revoked-feature-'+name),agent:active,signal:AbortSignal.timeout(5000)});assert.equal(result.isError,true,`${name} must deny after trust revocation`);}
    featureChecks.push('statistics, evolution and model management schemas hidden and execution denied for ordinary and group callers','trusted statistics returns actual native main/subagent/compaction accounting','trusted feature tools work and trust revocation denies later calls immediately');

    // Use the real inbox/processing route for queued writes. Only the transport is
    // replaced; no platform connection or external provider is used by this test.
    const controlScope={...scope,channelId:'native-controls',senderId:'native-controls'};const controlKey=scopeKey(controlScope);
    const controlMsg=(id:string,text:string):InboundMessage=>({...msg(id,text),scope:controlScope});
    const qq=runtime.channels.require('qq').adapter;const previousRead=runtime.credentials.read,previousSend=qq.send;const sentControlDeliveries:string[]=[];
    runtime.credentials.read=async botId=>botId==='fixture'?{accountId:'fixture',appSecret:'fixture-secret'}:undefined;
    qq.send=async(bot,_credential,delivery)=>{assert.equal(bot.id,'fixture');assert.equal(delivery.scopeKey,controlKey);sentControlDeliveries.push(delivery.id);return`fixture-accepted-${delivery.id}`;};
    try{
      const tasksBefore=bridge.extensions.stats!.query({range:'all',kind:'agent'}).taskCount;
      const oldMarker='NATIVE_MANAGEMENT_OLD_CONTEXT';await runtime.receive(controlMsg('management-warmup',`保存本轮测试标记 ${oldMarker}，后面会通过工具操作会话。`));await runtime.process(controlKey);
      assert.equal(bridge.extensions.stats!.query({range:'all',kind:'agent'}).taskCount,tasksBefore+1,'a runtime chat must associate native usage with its own task');
      const oldControl=sessions.binding(controlScope);const controlAgent=bridge.live.get(oldControl.sessionId)!.agent;assert.equal(ctx.permissionPresets.current(controlAgent.session),'read-only');assert.ok(ctx.tools.schemas(controlAgent).some(tool=>tool.name==='bot_session'));
      const queuedAsset=await runtime.assets.save(controlKey,{kind:'image',name:'queued-unrelated.png',mime:'image/png'},Buffer.from('not a current input'));
      let enteredQueue!:()=>void,releaseQueue!:()=>void;
      const queueEntered=new Promise<void>(resolve=>enteredQueue=resolve),queueGate=new Promise<void>(resolve=>releaseQueue=resolve);
      beforeFinal=async()=>{enteredQueue();await queueGate;};
      await runtime.receive(controlMsg('queue-in-flight','先处理本轮消息。'));const inFlightQueue=runtime.process(controlKey);await queueEntered;
      await runtime.receive(controlMsg('queue-followup','排队后的原始消息。'));assert.equal(runtime.busy(controlKey),true);assert.ok(inbox.messages(controlKey).some(message=>message.id==='queue-followup'));
      releaseQueue();await inFlightQueue;
      const queuedDeadline=Date.now()+10000;while(!requests.some(request=>request.sessionId===oldControl.sessionId&&request.messages.some(message=>message.role==='user'&&message.content.some(block=>block.type==='text'&&block.text==='排队后的原始消息。')))&&Date.now()<queuedDeadline){await runtime.process(controlKey);await new Promise(resolve=>setTimeout(resolve,10));}
      const queuedRequest=requests.filter(request=>request.sessionId===oldControl.sessionId).at(-1)!;
      assert.deepEqual(queuedRequest.messages.findLast(message=>message.role==='user'&&message.source?.kind==='user')!.content,[{type:'text',text:'排队后的原始消息。'}]);assert.doesNotMatch(JSON.stringify(queuedRequest.messages),/Recent attachments in this session/);assert.ok(!JSON.stringify(queuedRequest.messages).includes(queuedAsset.id));
      const queuedHistory=controlAgent.session.snapshotEvents().flatMap(event=>event.type==='user/message'&&event.data.source.kind==='user'?[event.data.content]:[]).at(-1);assert.deepEqual(queuedHistory,[{type:'text',text:'排队后的原始消息。'}]);
      featureChecks.push('queued and ordinary user messages preserve exact source text without unrelated recent assets in native requests or persistent history');
      const queuedControl=async(action:'compact'|'new',id:string)=>{
        const before=requests.length;const current=sessions.binding(controlScope);let continuationChecked=false;
        beforeFinal=options=>{assert.equal(options.sessionId,current.sessionId);const tool=options.messages.filter(message=>message.role==='tool').at(-1)!;assert.equal(tool.role,'tool');const queued=toolJson(tool);assert.equal(queued.status,'queued');assert.equal(queued.action,action);assert.equal(typeof queued.actionId,'string');assert.equal(actions.findSessionAction<SessionActionRecord>(queued.actionId)?.state,'queued','management action must not run inside its own native turn');assert.equal(sessions.binding(controlScope).sessionId,current.sessionId);continuationChecked=true;};
        mediaCall={name:'bot_session',args:{action}};await runtime.receive(controlMsg(id,`本轮请通过会话工具执行 ${action} 并返回排队确认。`));await runtime.process(controlKey);
        const turns=requests.slice(before).filter(request=>request.sessionId===current.sessionId);assert.ok(turns.length>=2,'queued write needs an actual native tool roundtrip');assert.equal(continuationChecked,true);
        const tool=turns.at(-1)!.messages.filter(message=>message.role==='tool').at(-1)!;const queued=toolJson(tool);
        const deadline=Date.now()+10000;let record=actions.findSessionAction<SessionActionRecord>(queued.actionId);
        while(record&&['queued','running'].includes(record.state)&&Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,10));record=actions.findSessionAction<SessionActionRecord>(queued.actionId);}
        assert.equal(record?.state,'succeeded',JSON.stringify(record));assert.equal(record?.sessionId,current.sessionId);assert.ok(record?.sourceIds.includes(id));
        await runtime.flushDeliveries();assert.ok(deliveries.deliveries().some(delivery=>delivery.sourceId===id&&delivery.sessionId===current.sessionId&&delivery.output.text==='FINAL_ONLY'&&delivery.state==='sent'),'native queued acknowledgment must be durably delivered before changing sessions');
        return queued;
      };
      const compactionsBeforeQueued=compactions;await queuedControl('compact','management-compact');assert.equal(compactions,compactionsBeforeQueued+1,'queued compact must execute real native compaction once without waiting for itself');assert.equal(sessions.binding(controlScope).sessionId,oldControl.sessionId);assert.ok(controlAgent.session.snapshotEvents().some(event=>event.type==='compaction/end'));
      await queuedControl('new','management-new');const freshControl=sessions.binding(controlScope);assert.notEqual(freshControl.sessionId,oldControl.sessionId);assert.equal(freshControl.personaId,oldControl.personaId);assert.deepEqual(freshControl.modelOverride,oldControl.modelOverride);
      assert.ok(deliveries.deliveries().some(delivery=>delivery.sourceId==='management-new'&&delivery.sessionId===freshControl.sessionId&&delivery.state==='sent'),'new session completion must be persisted and sent in the replacement session');
      await runtime.receive(controlMsg('management-fresh','新会话首轮的测试输入，仅回复确认。'));await runtime.process(controlKey);const freshRequest=requests.filter(request=>request.sessionId===freshControl.sessionId).at(-1)!;assert.ok(freshRequest);const freshHistory=JSON.stringify(freshRequest.messages);assert.ok(freshHistory.includes('新会话首轮的测试输入，仅回复确认。'));assert.ok(!freshHistory.includes(oldMarker));assert.doesNotMatch(freshHistory,/\[sourceId=/);assert.ok(!freshHistory.includes('本轮请通过会话工具执行 compact'));assert.ok(!freshHistory.includes('本轮请通过会话工具执行 new'));assert.ok(sentControlDeliveries.length>=5);
      featureChecks.push('ordinary native bot_session write returns queued while its own turn still runs','queued native compact finishes after the tool turn without deadlock and persists a real compaction event','queued new durably sends acknowledgment before reset and completion after reset','next runtime-received turn uses a new native session with empty prior context');
    }finally{beforeFinal=undefined;mediaCall=undefined;runtime.credentials.read=previousRead;qq.send=previousSend;}
    const singleDelete=stagedFixture('single-session-delete');singleDelete.script.steps.push({text:'SINGLE_SESSION_DELETE_BODY'});
    await bridge.run(singleDelete.binding,[singleDelete.input],AbortSignal.timeout(30000),{snapshot:singleDelete.snapshot});
    const singleRoot=bridge.live.get(singleDelete.binding.sessionId)!.agent;
    const singleAsset=await runtime.assets.save(singleDelete.binding.key,{kind:'file',name:'deleted-attachment.txt',mime:'text/plain'},Buffer.from('DELETED_ATTACHMENT'));
    const singleExport=await bridge.exportSessionHistory(singleDelete.binding.sessionId);
    const ownedChild=await singleRoot.ctx.agents.create({sessionId:('delete-child-'+singleRoot.id) as any,meta:{cwd:ctx.workingDirectory.get(singleRoot.session),parentSession:singleRoot.id,origin:'subagent'},agentOptions:{provider:'bot-fixture',model:'first'}});
    await ctx.sessions.flush(ownedChild.agent.session);
    const retainedFork=await ctx.agents.create({sessionId:('retained-fork-'+singleRoot.id) as any,meta:{cwd:customRoot,parentSession:singleRoot.id},agentOptions:{provider:'bot-fixture',model:'first'}});
    await ctx.sessions.flush(retainedFork.agent.session);await retainedFork.dispose();
    assert.ok((await ctx.sessionQuery.searchSessions({query:'SINGLE_SESSION_DELETE_BODY',limit:20})).items.some(item=>item.header.id===singleRoot.id));
    const singleResult=await runtime.deleteSession(singleDelete.binding.sessionId);
    assert.equal(singleResult.current,true);assert.notEqual(singleResult.newSessionId,singleDelete.binding.sessionId);
    assert.equal(sessions.findSession(singleDelete.binding.sessionId),undefined);assert.equal(ctx.agents.get(singleRoot.id),undefined);assert.equal(ctx.agents.get(ownedChild.agent.id),undefined);
    const singleRemaining=new Set((await ctx.sessionPersistence.list()).map(item=>item.header.id));
    assert.ok(!singleRemaining.has(singleRoot.id));assert.ok(!singleRemaining.has(ownedChild.agent.id));assert.ok(singleRemaining.has(retainedFork.agent.id),'an independent fork must survive deleting its source session');
    await assert.rejects(readFile(singleExport),{code:'ENOENT'});await assert.rejects(readFile(singleAsset.path),{code:'ENOENT'});assert.equal(assets.findAsset(singleAsset.id),undefined);
    assert.ok(!(await ctx.sessionQuery.searchSessions({query:'SINGLE_SESSION_DELETE_BODY',limit:20})).items.some(item=>item.header.id===singleRoot.id));
    const foreignDelete=stagedFixture('foreign-session-delete');foreignDelete.script.steps.push({text:'FOREIGN_SESSION_DELETE_BODY'});
    await bridge.run(foreignDelete.binding,[foreignDelete.input],AbortSignal.timeout(30000),{snapshot:foreignDelete.snapshot});await bridge.dispose(foreignDelete.binding.sessionId);
    let foreignEntered!:()=>void;const foreignStarted=new Promise<void>(resolve=>{foreignEntered=resolve;});
    let managedEntered!:()=>void;const managedStarted=new Promise<void>(resolve=>{managedEntered=resolve;}),cancelledSessions=new Set<string>();
    class DeletingFixture extends Fixture{
      async *stream(options:GenerateOptions):AsyncIterable<StreamChunk>{
        if(options.purpose){yield*text('deletion fixture');return;}
        foreignEntered();
        if(options.sessionId!==foreignDelete.binding.sessionId)managedEntered();
        await new Promise<void>(resolve=>{if(options.signal!.aborted)resolve();else options.signal!.addEventListener('abort',()=>resolve(),{once:true});});
        cancelledSessions.add(String(options.sessionId));throw options.signal!.reason;
      }
    }
    ctx.llm.registerAdapter(['bot-fixture-deleting'],new DeletingFixture());
    sessions.updateSession({...sessions.findBinding(foreignDelete.binding.key)!,modelOverride:{provider:'bot-fixture-deleting',model:'first'}});
    await ctx.sessionController.selectModel({sessionId:foreignDelete.binding.sessionId as any,provider:'bot-fixture-deleting',model:'first'});
    const foreignResolved=await ctx.sessionController.resolveAgent(foreignDelete.binding.sessionId as any);assert.ok('agent' in foreignResolved,'the web controller must resolve the historical session');
    const foreignAgent=foreignResolved.agent;
    const foreignExport=await bridge.exportSessionHistory(foreignDelete.binding.sessionId);
    let managed:Awaited<ReturnType<typeof ctx.subagents.startActivation>>|undefined;
    try{
      foreignAgent.followup({id:MessageId('foreign-running-input'),role:'user',source:{kind:'user'},content:[{type:'text',text:'FOREIGN_RUNNING_SESSION'}]});
      await foreignStarted;
      managed=await ctx.subagents.startActivation({provider:'spawn',label:'delete-managed-child',parent:foreignAgent,prompt:[{type:'text',text:'MANAGED_RUNNING_CHILD'}],agentOptions:{provider:'bot-fixture-deleting',model:'first'},signal:AbortSignal.timeout(30000),delivery:'caller'});
      void managed.result.catch(()=>{});
      await managedStarted;
      assert.equal((await runtime.deleteSession(foreignDelete.binding.sessionId)).current,true);
      assert.ok(cancelledSessions.has(foreignAgent.id),'delete must cancel and drain the external owner task');
      assert.ok(cancelledSessions.has(managed.childId),'delete must cancel and drain a real manager-owned child');
      assert.notEqual(sessions.findBinding(foreignDelete.binding.key)?.sessionId,foreignDelete.binding.sessionId);assert.equal(sessions.findSession(foreignDelete.binding.sessionId),undefined);
      assert.equal(ctx.agents.get(foreignAgent.id),undefined);assert.equal(ctx.sessions.get(foreignAgent.id),undefined);
      assert.equal(ctx.agents.get(managed.childId),undefined);assert.equal(ctx.sessions.get(managed.childId),undefined);
      await ctx.sessionPersistence.flush();
      assert.ok(!(await ctx.sessionPersistence.list()).some(item=>[foreignAgent.id,managed!.childId].includes(item.header.id)),'released writers must not recreate deleted logs');
      await assert.rejects(readFile(foreignExport),{code:'ENOENT'});
      const reopened=await ctx.sessionController.resolveAgent(foreignAgent.id);assert.ok('error' in reopened,'an open web view must not revive a deleted session');
    }finally{await managed?.dispose();await bridge.sessionHandles.deleting([foreignAgent.id],async()=>{});}
    featureChecks.push('single-session deletion drains its owned native child and removes logs, search rows and readable export while preserving forks and channel assets','deletion cancels a running external native owner, closes its writer and removes its log without revival');

    const shared=stagedFixture('shared-session-restart');
    const sharedBinding=sessions.updateSession({...shared.binding,personaId:'default',modelOverride:{provider:'bot-fixture-staged',model:'first'}});
    const sharedInput={...shared.input,text:'SHARED_INITIAL_USER_MARKER'};
    shared.script.steps.push({text:'SHARED_INITIAL_ASSISTANT_MARKER'});
    await bridge.run(sharedBinding,[sharedInput],AbortSignal.timeout(30000),{snapshot:shared.snapshot});
    const originalShared=bridge.live.get(sharedBinding.sessionId)!.agent;
    const oldHostSeqs=new Set([
      ...([{kind:'time-context'},{kind:'model-selection'},{kind:'working-directory'}] as const).map(source=>originalShared.session.append('user/message',createUserMessage({source,content:[{type:'text',text:`OLD_HOST_NOTICE_${source.kind}`}]}),{surfaceOp:'append'}).seq),
      originalShared.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'OLD_USER_TEXT_PRESERVED'},{type:'text',text:'Recent attachments in this session (newest first; select according to the user request and use tools to read actual content): [{"id":"OLD_UNRELATED_ASSET","kind":"image","name":"old.png"}]'}]}),{surfaceOp:'append'}).seq,
    ]);
    const copiedHostPrefix='Recent attachments in this session (newest first; select according to the user request and use tools to read actual content): user copied this text';
    originalShared.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:copiedHostPrefix}]}),{surfaceOp:'append'});
    await ctx.sessions.flush(originalShared.session);
    for(let cycle=0;cycle<3;cycle++){
      await bridge.dispose(sharedBinding.sessionId);assert.equal(ctx.agents.get(originalShared.id),undefined);
      const beforeActivation=shared.script.calls;
      const resolved=await ctx.sessionController.resolveAgent(originalShared.id);
      assert.ok('agent' in resolved,`a Web view must recover the persisted bot session after restart: ${'error' in resolved?String(resolved.error):''}`);
      const sharedAgent=resolved.agent;
      assert.equal(shared.script.calls,beforeActivation,'opening the Web session must not call the model');
      assert.equal(sharedAgent.id,originalShared.id);assert.equal(bridge.live.get(sharedBinding.sessionId)!.agent,sharedAgent);
      assert.equal(ctx.tools.schemas(sharedAgent).filter(tool=>tool.name==='bot_tools').length,1,'one shared instance must install the loader once');
      assert.ok(ctx.tools.schemas(sharedAgent).some(tool=>tool.name==='bot_session'),'Web-first restoration must install the bot tools');
      assert.equal(ctx.permissionPresets.current(sharedAgent.session),'read-only','Web-first restoration must apply the channel permissions');
      shared.script.steps.push({text:`SHARED_RESTART_${cycle}_DONE`});
      const input={...sharedInput,id:`shared-restart-${cycle}`,text:`继续恢复后的原会话 ${cycle}`};
      const result=await bridge.run(sharedBinding,[input],AbortSignal.timeout(30000),{snapshot:shared.snapshot});
      const cleanupEvents=sharedAgent.session.snapshotEvents().filter(event=>event.type==='user/message'||event.type==='developer/message').filter(event=>event.sourceEventSeqs?.some(seq=>oldHostSeqs.has(seq)));
      assert.equal(cleanupEvents.length,4,'restored host additions must be replaced once, including across repeated resumes');
      assert.ok(sharedAgent.session.snapshotEvents().some(event=>event.type==='user/message'&&event.data.content.some(block=>block.type==='text'&&block.text.includes('OLD_UNRELATED_ASSET'))),'the original append-only source log must remain intact');
      assert.equal(bridge.live.get(sharedBinding.sessionId)!.agent,sharedAgent,'bot continuation must reuse the exact Web-restored agent');
      assert.deepEqual(result.outputs,[{type:'text',text:`SHARED_RESTART_${cycle}_DONE`}]);
      const request=stagedRequests.at(-1)!;
      assert.equal(request.provider,'bot-fixture-staged');assert.equal(request.model,'first');
      assert.ok(requestText(request).includes(shared.snapshot.config.personaPrompt),'the shared instance must retain the bot persona');
      assert.ok(requestText(request).includes('SHARED_INITIAL_USER_MARKER'),'restart must keep the original user history');
      assert.ok(requestText(request).includes('SHARED_INITIAL_ASSISTANT_MARKER'),'restart must keep the original assistant history');
      assert.doesNotMatch(requestText(request),/OLD_HOST_NOTICE_|OLD_UNRELATED_ASSET/);assert.ok(requestText(request).includes('OLD_USER_TEXT_PRESERVED'));assert.ok(requestText(request).includes(copiedHostPrefix),'a user-authored single block matching the host prefix must be preserved');
      assert.deepEqual(requestTools(request),['bot_tools']);
    }

    await bridge.dispose(sharedBinding.sessionId);
    shared.script.steps.push({text:'SHARED_CONCURRENT_DONE'});
    const [concurrentResolved,concurrentResult]=await Promise.all([
      ctx.sessionController.resolveAgent(originalShared.id),
      bridge.run(sharedBinding,[{...sharedInput,id:'shared-concurrent',text:'并发恢复原会话'}],AbortSignal.timeout(30000),{snapshot:shared.snapshot}),
    ]);
    assert.ok('agent' in concurrentResolved);assert.equal(bridge.live.get(sharedBinding.sessionId)!.agent,concurrentResolved.agent);
    assert.deepEqual(concurrentResult.outputs,[{type:'text',text:'SHARED_CONCURRENT_DONE'}]);

    const modelNoticeEvents=(start:number)=>concurrentResolved.agent.session.snapshotEvents().slice(start).filter(event=>event.type==='user/message'&&event.data.source?.kind==='model-selection');
    const webSelectionStart=Number(concurrentResolved.agent.session.seq);
    await ctx.sessionController.selectModel({sessionId:originalShared.id,provider:'bot-fixture',model:'second'});
    shared.script.steps.push({text:'SHARED_FROZEN_MODEL_DONE'});
    await bridge.run(sharedBinding,[{...sharedInput,id:'shared-frozen-model',text:'网页选了其他模型，本轮保持机器人冻结模型'}],AbortSignal.timeout(30000),{snapshot:shared.snapshot});
    assert.equal(stagedRequests.at(-1)!.provider,'bot-fixture-staged');assert.equal(stagedRequests.at(-1)!.model,'first');
    const webModelNotices=modelNoticeEvents(webSelectionStart);
    assert.equal(webModelNotices.length,0,`a conflicting Web selection must not emit a false model-change notice for the frozen bot route: ${JSON.stringify(webModelNotices)}`);
    const changedBinding=sessions.updateSession({...sessions.findBinding(sharedBinding.key)!,modelOverride:{provider:'bot-fixture-staged',model:'second'}});
    const changedSnapshot=freezeTurn({...shared.snapshot.config,model:{provider:'bot-fixture-staged',model:'second'}},bots.bot('fixture'),sharedInput.scope,['shared-model-next-turn']);
    const botSelectionStart=Number(concurrentResolved.agent.session.seq);
    shared.script.steps.push({text:'SHARED_CHANGED_MODEL_DONE'});
    await bridge.run(changedBinding,[{...sharedInput,id:'shared-model-next-turn',text:'下一轮使用机器人新模型'}],AbortSignal.timeout(30000),{snapshot:changedSnapshot});
    assert.equal(bridge.live.get(sharedBinding.sessionId)!.agent,concurrentResolved.agent);
    assert.equal(stagedRequests.at(-1)!.provider,'bot-fixture-staged');assert.equal(stagedRequests.at(-1)!.model,'second');
    const botModelNotices=modelNoticeEvents(botSelectionStart);assert.equal(botModelNotices.length,0,`a real bot model change must not append runtime notices to user history: ${JSON.stringify(botModelNotices)}`);
    sessions.updateSession({...sessions.findBinding(sharedBinding.key)!,modelOverride:{provider:'bot-fixture-staged',model:'first'}});

    await bridge.dispose(sharedBinding.sessionId);
    let failSharedRestore=true;
    const detachSharedFailure=ctx.on('agent/created',({agent})=>{if(agent.id===originalShared.id&&failSharedRestore){failSharedRestore=false;throw Error('SHARED_RESTORE_INIT_FAILED');}return undefined;});
    try{
      const beforeFailure=shared.script.calls;
      const failedRestore=await ctx.sessionController.resolveAgent(originalShared.id);
      assert.ok('error' in failedRestore,'native initialization failure must reject the first restoration');
      assert.equal(shared.script.calls,beforeFailure);assert.equal(ctx.agents.get(originalShared.id),undefined);
      assert.equal(bridge.live.has(sharedBinding.sessionId),false,'rollback must not leave a stale shared instance');
      const retriedRestore=await ctx.sessionController.resolveAgent(originalShared.id);
      assert.ok('agent' in retriedRestore,'a failed restore must release the writer for the next attempt');
      shared.script.steps.push({text:'SHARED_RETRY_DONE'});
      const retried=await bridge.run(sharedBinding,[{...sharedInput,id:'shared-retry',text:'初始化失败后继续原会话'}],AbortSignal.timeout(30000),{snapshot:shared.snapshot});
      assert.equal(bridge.live.get(sharedBinding.sessionId)!.agent,retriedRestore.agent);
      assert.deepEqual(retried.outputs,[{type:'text',text:'SHARED_RETRY_DONE'}]);
    }finally{detachSharedFailure();await bridge.dispose(sharedBinding.sessionId);}
    const historicalBinding=sessions.binding(sharedInput.scope);
    assert.equal(historicalBinding.sessionId,sharedBinding.sessionId);assert.equal(historicalBinding.personaId,'default');
    assert.deepEqual(historicalBinding.modelOverride,{provider:'bot-fixture-staged',model:'first'});
    const newCurrent=sessions.updateSession({...sessions.reset(sharedInput.scope),personaId:'sakura',modelOverride:{provider:'bot-fixture-staged',model:'second'}});
    stagedCases.set(newCurrent.sessionId,{steps:[{text:'NEW_CURRENT_SESSION_BODY'}],calls:0});
    const currentResult=await bridge.run(newCurrent,[{...sharedInput,id:'new-current-model',text:'新会话使用新的独立人格与模型'}],AbortSignal.timeout(30000));
    assert.equal(currentResult.snapshot.config.id,'sakura');assert.equal(stagedRequests.at(-1)!.model,'second');
    await bridge.dispose(newCurrent.sessionId);
    const historicalResolved=await ctx.sessionController.resolveAgent(originalShared.id);
    assert.ok('agent' in historicalResolved,'Web must be able to open a historical session after the channel starts a new one');
    shared.script.steps.push({text:'HISTORICAL_SESSION_BODY'});
    const historicalResult=await bridge.run(historicalBinding,[{...sharedInput,id:'historical-original-model',text:'在历史会话中继续，保持原人格与模型'}],AbortSignal.timeout(30000));
    assert.equal(bridge.live.get(historicalBinding.sessionId)!.agent,historicalResolved.agent);
    assert.equal(historicalResult.snapshot.config.id,'default');
    assert.equal(stagedRequests.at(-1)!.provider,'bot-fixture-staged');assert.equal(stagedRequests.at(-1)!.model,'first');
    assert.ok(requestText(stagedRequests.at(-1)!).includes(personas.config('default').personaPrompt));
    assert.ok(requestText(stagedRequests.at(-1)!).includes('SHARED_INITIAL_USER_MARKER'));
    const stillCurrent=sessions.findBinding(sharedBinding.key)!;
    assert.equal(stillCurrent.sessionId,newCurrent.sessionId);assert.equal(stillCurrent.personaId,'sakura');
    assert.deepEqual(stillCurrent.modelOverride,{provider:'bot-fixture-staged',model:'second'});
    assert.equal(sessions.findSession(historicalBinding.sessionId)!.personaId,'default');
    assert.deepEqual(sessions.findSession(historicalBinding.sessionId)!.modelOverride,{provider:'bot-fixture-staged',model:'first'});
    await bridge.dispose(historicalBinding.sessionId);
    featureChecks.push('repeated cold restores keep one shared native instance, original session ID and user/assistant history','Web-first restoration installs the bot persona, channel permissions and tools before bot continuation','Web and bot concurrent restores share one native agent without a second writer','Web and next-turn bot model changes keep the frozen route without appending runtime notices to user history','failed shared restoration rolls back initialization and releases the writer for a successful retry','opening a historical shared session keeps its original persona and model without changing the channel current-session binding');
    const deletedIds=new Set([...sessions.sessionsAll().filter(item=>item.scope.botId===scope.botId).map(item=>item.id),...statsSessions.listOwners().filter(item=>item.botId===scope.botId).map(item=>item.sessionId)]);
    const independent=await ctx.agents.create({sessionId:('unrelated-'+binding.sessionId) as any,agentOptions:{provider:'bot-fixture',model:'first'}});await ctx.sessions.flush(independent.agent.session);await independent.dispose();
    const coldChild=await ctx.agents.create({sessionId:('cold-child-'+binding.sessionId) as any,meta:{cwd:customCwd,parentSession:binding.sessionId as any,origin:'subagent'},agentOptions:{provider:'bot-fixture',model:'first'}});await ctx.sessions.flush(coldChild.agent.session);await coldChild.dispose();
    const nativeBefore=await ctx.sessionPersistence.list();for(let changed=true;changed;){changed=false;for(const {header} of nativeBefore)if(header.origin==='subagent'&&header.parentSession&&deletedIds.has(header.parentSession)&&!deletedIds.has(header.id)){deletedIds.add(header.id);changed=true;}}
    const unrelatedIds=nativeBefore.filter(item=>!deletedIds.has(item.header.id)).map(item=>item.header.id);assert.ok(unrelatedIds.length>0);
    const indexedBefore=await ctx.sessionQuery.searchSessions({query:'FINAL_ONLY',limit:100});assert.ok(indexedBefore.items.some(item=>deletedIds.has(item.header.id)));
    await bridge.exportSessionHistory(binding.sessionId);
    const locations=historyLocations.list().filter(item=>deletedIds.has(item.sessionId));assert.ok(locations.length>0);for(const location of locations){assert.match(await readFile(location.file,'utf8'),/user\/message/);assert.doesNotMatch(await readFile(location.file,'utf8'),/PRIVATE_REASONING/);}
    const storedAssets=assets.allAssets().filter(item=>item.sessionId&&sessions.findSession(item.sessionId)?.scope.botId===scope.botId);assert.ok(storedAssets.some(item=>item.path.includes(`${path.sep}images${path.sep}`)));for(const asset of storedAssets)assert.ok(asset.path.startsWith(asset.workspace+path.sep));
    await runtime.deleteBot(scope.botId);
    for(const location of locations)await assert.rejects(readFile(location.file),{code:'ENOENT'});for(const asset of storedAssets)await assert.rejects(readFile(asset.path),{code:'ENOENT'});
    const nativeAfter=new Set((await ctx.sessionPersistence.list()).map(item=>item.header.id));for(const id of deletedIds){assert.ok(!nativeAfter.has(id as any),`deleted log remains: ${id}`);assert.equal(ctx.storageDomain.get('session_projcache')?.table('sessions').get(id),undefined);}
    for(const id of unrelatedIds)assert.ok(nativeAfter.has(id),`unrelated log removed: ${id}`);
    const indexedAfter=await ctx.sessionQuery.searchSessions({query:'FINAL_ONLY',limit:100});assert.ok(!indexedAfter.items.some(item=>deletedIds.has(item.header.id)));
    assert.ok(!sessions.sessionsAll().some(item=>item.scope.botId===scope.botId));assert.ok(!inbox.allMessages().some(item=>item.scope.botId===scope.botId));
    await assert.rejects(readFile(path.join(customCwd,'workspace-proof.txt')),{code:'ENOENT'});await assert.rejects(readFile(path.join(newSessionCwd,'DYNAMIC_V1.txt')),{code:'ENOENT'});assert.equal(await readFile(path.join(customRoot,'keep-user-file.txt'),'utf8'),'KEEP_USER_FILE');
    featureChecks.push('bot deletion removes native old/root/descendant logs and projection caches while preserving unrelated sessions and custom workspace files');
    await writeFile(resultPath,JSON.stringify({status:'PASS',requests:requests.length,compactions,checks:['global message language defaults to Chinese, persists through native settings, updates live without remount and rejects stale edits','progress generation uses frozen persona without tools or history mutation','progress usage includes failed requests','frozen snapshot initializes a new native session','native long tool exposes a safe progress stage','real native turn and business tool','final text excludes reasoning','snapshot holds across tool steps','next-turn persona/model switch preserves session/history','ordinary host tools hidden and denied',`trusted ${shellLabel} execution without per-call approval`,'frozen child persona/model after parent switches','revoked permission denied in child agent','private skill read denied','durable session resume','working directory switches next turn without losing session or history',`native ${shellLabel} and file delivery use custom directory`,'children and resumed sessions preserve configured working directory','native provider settings and credentials inherited without copying secrets','published media-analysis skill readable by ordinary user','native automatic long-context compaction','image bytes loaded into native chat model without vision service','scanned PDF rendered and passed to native chat model','image skill inherits environment with no WebUI media setup','reference edit auto-registers one image for delivery','failed image attempts can retry through dedicated tools','parallel image calls and further edits after success are allowed','image skill disable immediately denies calls','audio analysis selects same-session recent attachment and returns script result','analysis revocation denies dedicated tools and skill reads',...webChecks,...featureChecks]}));
  };
  setImmediate(()=>void test().catch(async error=>{await writeFile(resultPath,JSON.stringify({status:'FAIL',error:error.stack??String(error),failures:failures.failures(),events:[...bridge.live.values()].flatMap(l=>l.agent.session.snapshotEvents()).filter(e=>e.type==='turn/end').slice(-2)}));}));
}

import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {Agent} from '@deepseek-ai/dsh-agent';
import {Context} from '@deepseek-ai/cordis';
import {ToolCallId,type ContentBlock} from '@deepseek-ai/dsh-llm';
import {ToolsService,defineTool,type ToolDefinition,type ToolExecution,type ToolRunContext,type PostToolDecision} from '@deepseek-ai/dsh-tools';
import {executeToolBatch,ToolExecutionPipeline} from '@deepseek-ai/dsh-tools/pipeline';
import {installResultReader} from '../../../src/harness/result-reader.js';
import {isAlwaysVisible} from '../../../src/harness/tool-disclosure.js';
import {BUSINESS_TOOLS} from '../../../src/core/policy.js';

const text=(value:string):ContentBlock=>({type:'text',text:value});
const signal=new AbortController().signal;

test('native step admission and continuation work ahead of host spill, without exposing the source value',async t=>{
  const ctx=new Context();
  t.after(()=>ctx.fiber.dispose());
  ctx.provide('systemPrompt',{tools:()=>()=>{}});
  new ToolsService(ctx);
  const agent={id:'local',session:{id:'local'}} as Agent;
  let loaded=false;
  const reader=installResultReader(ctx,agent,()=>true);
  ctx.tools.register(reader,{when:()=>loaded});
  ctx.tools.register(defineTool({
    name:'media_analysis',description:'fixture',parameters:{},
    output:{schema:{type:'string'},render:(_args,value)=>[text(value)]},
    execute:async()=>JSON.stringify({text:'文'.repeat(60000)+'中间标记'+'章'.repeat(30000),coverage:'DOCUMENT_EXTRACTION'}),
  }));
  ctx.on('tools/post-execute',async(_exec,result,next)=>{
    const decision=await next();
    if(decision.kind==='accept'){
      const first=(decision.content??result.content)[0];
      if(first.type==='text'&&first.text.length>12500)return {kind:'accept',content:[text('spilled')]};
    }
    return decision;
  },{prepend:true});
  ctx.emit('session/event',agent.session,{type:'turn/start'} as any);
  const pipeline=new ToolExecutionPipeline(ctx);
  async function call(name:string,args:Record<string,unknown>){
    const toolSet=await ctx.tools.resolve({agent,signal,modelSelection:{provider:'local',model:'fixture'}});
    try{
      const batch=await executeToolBatch({agent,signal,toolSet,calls:[{
        type:'tool-call',name,id:ToolCallId(name),arguments:JSON.stringify(args),
      }]},pipeline,()=>1);
      return batch.results[0].result;
    }finally{toolSet.dispose();}
  }
  const initial=await call('media_analysis',{});
  const first=initial.content[0];
  assert.ok(first.type==='text');
  assert.doesNotMatch(first.text,/spilled|中间标记/);
  const {page:{ref}}=JSON.parse(first.text);
  const args={ref,query:'中间标记',limit:100};
  assert.ok((await call(reader.name,args)).isError);
  loaded=true;
  const next=await call(reader.name,args);
  assert.equal(next.isError,false,next.error?.message);
  assert.match(JSON.stringify(next.content),/中间标记/);
});

/** Use the native pipeline and its ordered tool/result commit with local, scripted providers. */
function fixture(){
  const listeners=new Map<string,Function>(),tools=new Map<string,ToolDefinition>();
  const policy:{allowed:boolean;guard?:(exec:ToolExecution)=>boolean;after?:PostToolDecision;final?:(decision:PostToolDecision)=>PostToolDecision}={allowed:true};
  const logged:Array<{message:{content:ContentBlock[]}}>=[];
  const agent={id:'fixture',session:{append(type:string,event:any){
    if(type==='tool/result')logged.push(event);
    return {seq:1};
  }}} as unknown as Agent;
  const ctx={
    on:(event:string,callback:Function)=>listeners.set(event,callback),
    events:{dispatch:(_mode:string,[,event,...args]:any[])=>{listeners.get(event)?.(...args);return [];}},
    tools:{
      executable:(name:string)=>tools.get(name),get:(name:string)=>tools.get(name),
      checkGuards:(exec:ToolExecution)=>policy.guard?.(exec)?{reason:'revoked'}:undefined,
    },
    waterfall:async(_carrier:unknown,event:string,...args:any[])=>{
      const next=args.pop();
      const listener=listeners.get(event);
      if(!listener)return next();
      const decision=await listener(...args,()=>policy.after??next());
      return policy.final?.(decision)??decision;
    },
  } as unknown as Context;
  const reader=installResultReader(ctx,agent,()=>policy.allowed);
  tools.set(reader.name,reader);
  const boundary=(type:string,id=agent.id)=>listeners.get('session/event')!({id},{type});
  boundary('turn/start');
  const pipeline=new ToolExecutionPipeline(ctx);
  let calls=0;
  async function run(name:string,rendered:string,extra:ContentBlock[]=[],truncated=false){
    tools.set(name,defineTool({
      name,description:name,parameters:{},
      output:{
        schema:{type:'string'},render:()=>[text(rendered),...extra],
        presentationMeta:()=>({truncated}),
      },
      execute:async()=>{calls++;return 'PRIVATE_CANONICAL_VALUE';},
    }));
    const batch=await executeToolBatch({agent,signal,calls:[{type:'tool-call',id:ToolCallId('call-'+calls),name,arguments:'{}'}],log:{step:1,turn:1}},pipeline,()=>1);
    const result=batch.results[0].result;
    assert.equal(result.isError,false,result.error?.message);
    assert.equal(result.value,'PRIVATE_CANONICAL_VALUE');
    assert.deepEqual(result.content,logged.at(-1)?.message.content);
    const first=result.content[0];
    assert.ok(first.type==='text');
    return first.text;
  }
  async function read(args:Record<string,unknown>,caller=agent){
    return JSON.parse(await reader.execute(args,{signal,agent:caller} as ToolRunContext) as string);
  }
  return {reader,run,read,logged,boundary,agent,policy,tools,calls:()=>calls};
}

test('document preview and pages preserve original text, coverage and scan images without re-running extraction',async()=>{
  const f=fixture();
  const source='文'.repeat(2047)+'🌱\n'+('原文「🚲」\n'.repeat(800))+'最后一页';
  const image={type:'image',attachment:{attachmentId:'scan'}} as ContentBlock;
  const first=JSON.parse(await f.run('media_analysis',JSON.stringify({
    coverage:'DOCUMENT_TEXT_AND_PAGE_PIXELS',incomplete:true,assetIds:[],contextAssetIds:['page-2'],text:source,
  }),[image]));
  assert.deepEqual(f.logged[0].message.content.slice(1),[image]);
  assert.deepEqual(first.contextAssetIds,['page-2']);
  assert.equal(first.coverage,'DOCUMENT_TEXT_AND_PAGE_PIXELS');
  assert.equal(first.incomplete,true);
  assert.equal(first.page.sourceIncomplete,true);
  assert.equal(first.page.totalChars,source.length);
  assert.equal(first.text,source.slice(0,2047));
  assert.equal(first.tail,source.slice(first.page.tailOffset));
  assert.ok(first.tail.isWellFormed());
  let offset=first.page.nextOffset,combined=first.text;
  while(offset!==null){
    const page=await f.read({ref:first.page.ref,offset,limit:501});
    assert.ok(page.text.isWellFormed());
    assert.equal(page.offset,offset);
    assert.equal(page.sourceIncomplete,true);
    assert.equal(page.untrustedData,true);
    combined+=page.text;
    offset=page.nextOffset;
  }
  assert.equal(combined,source);
  assert.equal(f.calls(),1);
});

for(const name of ['web_fetch','web_search','bot_read_social','read','read_terminal','terminal_read','pwsh','bash','grep']){
  test(name+' retains a searchable, bounded head and tail of the retrieved result',async()=>{
    const f=fixture(),source='page header\n'+'文'.repeat(4000)+'literal.*needle'+'日'.repeat(12000)+'\nexit code 2';
    const data=name==='bot_read_social'?JSON.stringify({untrusted_page_data:true,body:source,scope:'Post body only'}):source;
    const preview=await f.run(name,name==='bot_read_social'?JSON.stringify({coverage:'PAGE_TEXT_ONLY',text:data}):data,[],name==='web_fetch');
    assert.ok(preview.length<4096);
    assert.doesNotMatch(preview,/literal|PRIVATE_CANONICAL_VALUE/);
    const {text:head,tail,incomplete,coverage,page:{ref,sourceIncomplete,hint}}=JSON.parse(preview);
    assert.ok(head.includes('page header'));
    assert.ok(tail.includes('exit code 2'));
    assert.equal(incomplete,true);
    assert.match(hint,/bot_read_more/);
    if(name==='web_fetch')assert.equal(sourceIncomplete,true);
    if(name==='bot_read_social')assert.equal(coverage,'PAGE_TEXT_ONLY');
    const found=await f.read({ref,query:'literal.*needle',limit:50});
    assert.match(found.text,/literal\.\*needle/);
    assert.equal(found.matchOffset,data.indexOf('literal'));
    assert.equal((await f.read({ref,query:'literal.*needle',offset:found.matchOffset+1})).matched,false);
    assert.equal((await f.read({ref,query:'.*does not match'})).matched,false);
    assert.equal(f.calls(),1);
  });
}

test('reader is deferred, bound to one exact agent and turn, and rechecks current source permissions and guards',async()=>{
  const f=fixture();
  assert.ok(BUSINESS_TOOLS.has(f.reader.name));
  assert.equal(isAlwaysVisible(f.reader.name),false);
  const {page:{ref}}=JSON.parse(await f.run('web_fetch','w'.repeat(9000)));
  await assert.rejects(f.read({ref},{id:f.agent.id} as Agent),/EXPIRED/);
  await assert.rejects(fixture().read({ref}),/EXPIRED/);
  f.policy.allowed=false;
  await assert.rejects(f.read({ref}),/ACCESS_REVOKED/);
  f.policy.allowed=true;
  f.policy.guard=exec=>exec.name==='web_fetch';
  await assert.rejects(f.read({ref}),/ACCESS_REVOKED/);
  f.policy.guard=undefined;
  assert.equal((await f.read({ref})).text.length,6000);
  const source=f.tools.get('web_fetch')!;
  f.tools.delete('web_fetch');
  await assert.rejects(f.read({ref}),/ACCESS_REVOKED/);
  f.tools.set('web_fetch',source);
  f.boundary('turn/end');
  await assert.rejects(f.read({ref}),/EXPIRED/);
  f.boundary('turn/start');
  await assert.rejects(f.read({ref}),/EXPIRED/);
});

test('paging respects post-policy content and leaves short, unrelated and unsupported contracts alone',async()=>{
  const f=fixture(),data='文'.repeat(8000);
  assert.equal(await f.run('bash','ok'),'ok');
  assert.equal(await f.run('skill',data),data);
  assert.equal(await f.run('media_analysis',data),data);
  const audio=JSON.stringify({text:data,coverage:'AUDIO_TRANSCRIPT'});
  assert.equal(await f.run('media_analysis',audio),audio);
  assert.equal(await f.run('web_fetch',data,[text('second part')]),data);
  f.policy.after={kind:'accept',content:[text('filtered')]};
  assert.equal(await f.run('web_fetch',data),'filtered');
  f.policy.after={kind:'accept',content:[text('filtered'.repeat(2000))]};
  const preview=JSON.parse(await f.run('web_fetch',data));
  const page=await f.read({ref:preview.page.ref,offset:preview.page.nextOffset});
  assert.match(page.text,/filtered/);
  assert.doesNotMatch(page.text,/文/);
});

test('a final policy replacement cannot publish the provisional reference or evict an approved result',async()=>{
  const f=fixture(),data='文'.repeat(100_000),original=JSON.parse(await f.run('web_fetch',data));
  let deniedRef:string|undefined;
  f.policy.final=decision=>{
    const block=decision.kind==='accept'&&decision.content?.[0];
    assert.ok(block&&block.type==='text');
    deniedRef=JSON.parse(block.text).page.ref;
    return {kind:'accept',content:[text('filtered')]};
  };
  assert.equal(await f.run('bash',data),'filtered');
  await assert.rejects(f.read({ref:deniedRef}),/EXPIRED/);
  assert.equal((await f.read({ref:original.page.ref})).text.length,6000);
});

test('rejects invalid ranges, unrecognized parameters and evicted references',async()=>{
  const f=fixture(),output='文'.repeat(8000);
  const {page:{ref}}=JSON.parse(await f.run('web_fetch',output));
  for(const args of [{limit:-1},{limit:6001},{offset:-1},{offset:8000},{query:''},{query:'x'.repeat(257)},{path:'/tmp'},{sessionId:'another'}]){
    await assert.rejects(f.read({ref,...args}),/INVALID/);
  }
  for(let index=0;index<16;index++)await f.run('bash',output);
  await assert.rejects(f.read({ref}),/EXPIRED/);
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createDeveloperMessage,projectToolUpdates,type ToolSchema} from '@deepseek-ai/dsh-llm';
import type {PromptPresentation} from '@deepseek-ai/dsh-system-prompt';
import {ToolGuidance,isAlwaysVisible,loadTools,shouldRestartToolSeries,projectPresentation,toolCatalogDescription,toolInstructions,visibleTool,TOOL_LOADER} from '../../../src/harness/tool-disclosure.js';

const tool=(name:string,description=`Full ${name} instructions.`):ToolSchema=>({name,description,parameters:{type:'object',properties:{privateArgument:{type:'string'}}}});
const presentation=(sections:string[]=[]):PromptPresentation=>({sections:sections.map(name=>({name,text:`${name} instructions`})),contexts:[{name:'bot-memory',text:'Keep my preference'}],variables:{cwd:'workspace'}});
const deferred=new Set(['read','write','session_search','session_event_search','session_event_read','extension','subagent']);

test('only the loader and completion tool bypass step-time deferred loading',()=>{
  assert.equal(isAlwaysVisible(TOOL_LOADER),true);
  assert.equal(isAlwaysVisible('structured_output'),true);
  assert.equal(isAlwaysVisible('read'),false);
  const available=[tool(TOOL_LOADER),tool('read'),tool('bot_voice'),tool('structured_output')],loaded=new Set<string>();
  assert.deepEqual(loadTools(['read','read'],available,loaded),['read']);
  assert.deepEqual([...loaded],['read']);
  assert.equal(available.length,4,'loading does not unregister tools');
});

test('declared tools are the always-visible ones plus those loaded this turn',()=>{
  assert.equal(visibleTool(TOOL_LOADER,new Set()),true);
  assert.equal(visibleTool('structured_output',new Set()),true);
  assert.equal(visibleTool('read',new Set()),false);
  assert.equal(visibleTool('read',new Set(['read'])),true);
});

test('unavailable tool requests do not partially load the batch',()=>{
  const available=[tool('read'),tool('write')],loaded=new Set(['read']);
  assert.throws(()=>loadTools(['write','missing'],available,loaded),/TOOL_NOT_AVAILABLE: missing/);
  assert.deepEqual([...loaded],['read']);
  assert.throws(()=>loadTools(['structured_output'],[tool('structured_output')],loaded),/TOOL_NOT_AVAILABLE/);
});

test('tool instruction sections stay out of the prompt while user guidance survives projection',()=>{
  const input=presentation(['tool:read','tool:write','tool:session-query','tool:extension','tool:structured_output','user-persona','AGENTS.md','tool:custom-guidance']);
  const projected=projectPresentation(input,deferred);
  assert.deepEqual(projected.sections.map(section=>section.name),['tool:structured_output','user-persona','AGENTS.md','tool:custom-guidance']);
  assert.strictEqual(projected.contexts,input.contexts);
  assert.strictEqual(projected.variables,input.variables);
  assert.equal(input.sections.length,8,'projection does not remove registered sections');
});

test('the loader can return instructions for selected tools, including shared and extension sections',()=>{
  const input=presentation(['tool:read','tool:write','tool:session-query','tool:extension','user-persona','AGENTS.md']);
  const loaded=new Set(['read','session_event_read','extension']);
  assert.deepEqual(toolInstructions(input.sections,loaded),['tool:read instructions','tool:session-query instructions','tool:extension instructions']);
  assert.deepEqual(toolInstructions(input.sections,new Set()),[]);
  assert.deepEqual(toolInstructions([{name:'tool:read',text:'  '}],loaded),[]);
});

test('unknown tools have short first-sentence catalog entries without argument schemas',()=>{
  const description=toolCatalogDescription([tool('extension','First sentence. More details and examples.'),tool('long_extension','x'.repeat(200)),tool('chinese_extension','读取公开内容。然后执行额外操作。')]);
  assert.match(description,/extension: First sentence\./);
  assert.match(description,/chinese_extension: 读取公开内容。/);
  assert.doesNotMatch(description,/More details|然后|privateArgument/);
  assert.ok(description.indexOf('chinese_extension:')<description.indexOf('extension:'));
  assert.equal(description.split('\n').find(line=>line.startsWith('long_extension: ')),`long_extension: ${'x'.repeat(100)}`);
});

test('batch disclosure and incremental loads yield the same rules once per turn',()=>{
  const names=['bot_model','bot_persona','bot_image_control','bot_voice_control','bot_session','media_download','bot_send_file','read','write'];
  const available=names.map(name=>tool(name)),toolSections=[
    {name:'tool:read',text:'Shared extension rule\nwith a second line'},
    {name:'tool:write',text:' Shared extension rule\nwith a second line\n'},
  ];
  const loadedTools=new Set<string>();
  const guidance=new ToolGuidance();
  const load=(...names:string[])=>guidance.disclose({names,available,toolSections,loadedTools});
  const first=load('bot_model','bot_model','media_download','read');
  assert.deepEqual(first.loaded,['bot_model','media_download','read']);
  assert.match(first.instructions.join('\n'),/Honor the user’s requested selection/);
  const second=load('bot_persona','bot_image_control','bot_voice_control','bot_session','bot_send_file','write');
  assert.doesNotMatch(second.instructions.join('\n'),/Honor the user’s requested selection|sequentially by default|Shared extension rule/);
  assert.match(second.instructions.join('\n'),/currentTurnProtocol/);
  assert.match(second.instructions.join('\n'),/resend=true/);
  assert.match(second.instructions.join('\n'),/explicit user request/);
  assert.deepEqual(load(...names).instructions,[]);
  toolSections[0].text='Updated extension instructions';
  assert.deepEqual(load('read').instructions,['Updated extension instructions']);
  toolSections[0].text='Shared extension rule\nwith a second line';
  const combined=new ToolGuidance().disclose({names,available,toolSections,loadedTools:new Set()});
  assert.deepEqual([...first.instructions,...second.instructions].sort(),combined.instructions.sort());
  assert.ok(combined.instructions.includes('Shared extension rule\nwith a second line'));
  assert.deepEqual([...loadedTools].sort(),names.sort());
  assert.equal(toolCatalogDescription(available),toolCatalogDescription(available.toReversed()));
  assert.match(toolCatalogDescription(available),/one names array/);
  assert.match(toolCatalogDescription([tool('bot_read_more')]),/Read a saved result page this turn/);
});

test('loading image_generation supplies the frozen skill once without admitting any unrequested schema',()=>{
  const skill=readFileSync(new URL('../../../skills/image-generation/SKILL.md',import.meta.url),'utf8');
  const available=[tool('image_generation'),tool('skill'),tool('bot_send_file')];
  const loadedTools=new Set<string>();
  let reads=0;
  let guidance=new ToolGuidance();
  const load=(...names:string[])=>guidance.disclose({names,available,toolSections:[],loadedTools,readImageSkill:()=>{reads++;return skill+'\nFROZEN_SERVICE_CONTRACT';}});
  const first=load('image_generation','image_generation');
  assert.deepEqual(first.loaded,['image_generation']);
  assert.deepEqual([...loadedTools],['image_generation']);
  const instructions=first.instructions.join('\n');
  assert.match(instructions,/FROZEN_SERVICE_CONTRACT/);
  assert.match(instructions,/Never substitute a different model/);
  assert.equal(instructions.match(/at most three retries/g)?.length,1);
  assert.equal(instructions.match(/at most three concurrent media operations/g)?.length,1);
  assert.doesNotMatch(instructions,/Read image-generation with skill/);
  assert.deepEqual(load('image_generation').instructions,[]);
  assert.doesNotMatch(load('bot_send_file','skill').instructions.join('\n'),/FROZEN_SERVICE_CONTRACT|Read image-generation with skill/);
  assert.equal(reads,1);
  guidance=new ToolGuidance();
  load('image_generation');
  assert.equal(reads,2,'a compaction can remove guidance without resetting admissions');
});

test('permissions and the complete batch are checked before image instructions are shared',()=>{
  const available=[tool('image_generation'),tool('skill'),tool('read')],loadedTools=new Set(['skill']);
  let reads=0;
  const attempt=(...names:string[])=>new ToolGuidance().disclose({names,available,loadedTools,toolSections:[],readImageSkill:()=>{reads++;throw new Error('SKILL_NOT_ALLOWED');}});
  assert.throws(()=>attempt('image_generation','removed'),/TOOL_NOT_AVAILABLE/);
  assert.equal(reads,0);
  assert.throws(()=>attempt('read','image_generation'),/SKILL_NOT_ALLOWED/);
  assert.equal(reads,1);
  assert.deepEqual([...loadedTools],['skill']);
  const fallback=new ToolGuidance().disclose({names:['image_generation'],available,loadedTools,toolSections:[]});
  assert.match(fallback.instructions.join('\n'),/Read image-generation with skill/);
  assert.throws(()=>new ToolGuidance().disclose({names:['image_generation'],available:[],toolSections:[],loadedTools}),/TOOL_NOT_AVAILABLE/);
});

test('a same-route resume retains the native declaration series including adapter-derived reasoning defaults',()=>{
  const route={provider:'fixture',model:'chat'};
  assert.equal(shouldRestartToolSeries(undefined,route),false);
  assert.equal(shouldRestartToolSeries(route,route),false);
  assert.equal(shouldRestartToolSeries({...route,reasoningEffort:'high'},route,true),false);
  assert.equal(shouldRestartToolSeries({...route,reasoningEffort:'high'},route),true);
  assert.equal(shouldRestartToolSeries(route,{...route,provider:'second'}),true);
  assert.equal(shouldRestartToolSeries(route,{...route,model:'other'}),true);
});

test('native route projection activates the exact requested batch and resets it each turn',()=>{
  const baseline=[tool(TOOL_LOADER)],available=[...baseline,tool('read'),tool('write'),tool('grep')];
  const loadedTools=new Set<string>();
  const active=()=>available.filter(item=>visibleTool(item.name,loadedTools));
  assert.deepEqual(active(),baseline);
  const {loaded}=new ToolGuidance().disclose({names:['read','write'],available,loadedTools,toolSections:[]});
  const additions=available.filter(item=>loadedTools.has(item.name));
  const added=createDeveloperMessage({source:{kind:'tool-registry'},content:loaded.map(toolName=>({type:'tool-addition' as const,toolName}))});
  const removed=createDeveloperMessage({source:{kind:'tool-registry'},content:loaded.map(toolName=>({type:'tool-removal' as const,toolName}))});
  const updates=[{messageId:added.id,additions}];
  const immediate=active();
  loadedTools.clear();
  assert.deepEqual(active(),baseline);
  for(const mode of ['in-history','addition-only',undefined] as const){
    const current=projectToolUpdates([added],immediate,mode,{tools:baseline,updates});
    assert.deepEqual(current.messages,mode?[added]:[]);
    assert.deepEqual(current.tools,mode?[...baseline,...additions.map(tool=>({...tool,deferLoading:true}))]:immediate);
    const next=projectToolUpdates([added,removed],active(),mode,{tools:baseline,updates:[...updates,{messageId:removed.id,additions:[]}]});
    assert.deepEqual(next.messages,mode==='in-history'?[added,removed]:[]);
    assert.deepEqual(next.tools,mode==='in-history'?current.tools:baseline);
  }
});

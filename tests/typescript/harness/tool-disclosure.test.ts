import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {ToolSchema} from '@deepseek-ai/dsh-llm';
import type {PromptPresentation} from '@deepseek-ai/dsh-system-prompt';
import {isAlwaysVisible,loadTools,projectPresentation,toolCatalogDescription,toolInstructions,visibleTool,TOOL_LOADER} from '../../../src/harness/tool-disclosure.js';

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

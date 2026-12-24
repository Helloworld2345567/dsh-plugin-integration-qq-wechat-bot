import test from 'node:test';
import assert from 'node:assert/strict';
import {TurnMedia,mediaRequestKey,transcriptRequest} from '../../../src/harness/turn-media.js';

const signal=new AbortController().signal;
const key=(options:Record<string,unknown>,inputs=['a','b'],route='model')=>mediaRequestKey('image_edit',inputs,route,options);

test('image dispatch keys retain source order, service, batch, and all generation parameters',()=>{
  const ref=key({prompt:'A',width:50});
  assert.equal(key({n:1,output_format:'jpg',width:50,prompt:'A',keepInputs:true,deliver:false,newVersion:true}),ref);
  for(const different of [key({prompt:'A',width:60}),key({prompt:'A',width:50,n:2}),
    key({prompt:'A',width:50},['b','a']),key({prompt:'A',width:50},undefined,'changed')])assert.notEqual(different,ref);
});

test('concurrent requests share work within one turn while visibility and explicit versions remain separate',async()=>{
  const memory=new TurnMedia(),child=memory.fork();
  memory.pixels.add('i');memory.transcripts.add('a');memory.answers.add('q');
  assert.equal(child.pixels.size+child.transcripts.size+child.answers.size,0);
  let calls=0;
  const run=(m:TurnMedia,extra=false)=>m.run('img',true,extra,signal,async()=>({assetIds:[String(++calls)]}));
  const [one,two,extra]=await Promise.all([run(memory),run(child),run(memory,true)]);
  assert.deepEqual(two.result,one.result);assert.ok(two.reused);assert.equal(calls,2);
  assert.notDeepEqual(extra.result,one.result);assert.equal(extra.reused,false);
  assert.deepEqual((await run(memory)).result,one.result);
  memory.clearVisibility();
  assert.equal(memory.pixels.size+memory.transcripts.size+memory.answers.size,0);
  await run(new TurnMedia());assert.equal(calls,3);
});

test('terminal and potentially billed failures suppress repeated dispatch, transient retries remain bounded',async()=>{
  const memory=new TurnMedia();
  for(const reason of ['IMAGE_CONFIGURATION_INVALID','PROVIDER_HTTP_403','PROVIDER_CONNECTION_FAILED_MAY_BE_BILLED','MODEL_TIMEOUT_MAY_BE_BILLED']){
    let count=0;
    const dispatch=async()=>{count++;throw Error(reason);};
    await assert.rejects(memory.run(reason,true,false,signal,dispatch),new RegExp(reason));
    await assert.rejects(memory.run(reason,true,true,signal,dispatch),/DO_NOT_RETRY/);
    assert.equal(count,1);
  }
  const run=()=>memory.run('transient',true,false,signal,async()=>{throw Error('PROVIDER_HTTP_503');});
  for(let i=0;i<4;i++)await assert.rejects(run(),/PROVIDER_HTTP_503/);
  await assert.rejects(run(),/IMAGE_RETRY_LIMIT/);
});

test('a transcript request is narrow, incomplete analyses are not reused and cancelled readers cannot reuse a result',async()=>{
  assert.ok(transcriptRequest(undefined));assert.ok(transcriptRequest('请转写'));assert.ok(transcriptRequest('Transcribe the audio.'));
  assert.ok(!transcriptRequest('请转写并分析语气'));assert.ok(!transcriptRequest('Transcribe the second sentence again'));
  const memory=new TurnMedia();
  let count=0;
  const dispatch=async()=>({text:'speech',assetIds:[],incomplete:++count===1});
  for(let i=0;i<3;i++)await memory.run('audio',false,false,signal,dispatch);
  await assert.rejects(memory.run('audio',false,false,AbortSignal.abort(),dispatch),/abort/i);
  assert.equal(count,2);
});

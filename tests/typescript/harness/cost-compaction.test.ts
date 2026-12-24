import assert from 'node:assert/strict';
import test from 'node:test';
import {CostCompaction,paysBack} from '../../../src/harness/cost-compaction.js';
import {estimateCost} from '../../../src/core/usage-policy.js';
import type {StatsService} from '../../../src/core/stats.js';

const route={provider:'fixture',model:'chat'};
const price={currency:'CNY',input:1,read:.01,output:4};
function series(hits=0,output=100):ReturnType<StatsService['recentUsage']>{
  const usage={inputTokens:60000-hits,cacheReadTokens:hits,cacheWriteTokens:0,outputTokens:output};
  return Array.from({length:4},(_,at)=>({...route,at,usage,outputRate:price.output,currency:price.currency,cost:estimateCost(usage,price)}));
}

test('cost policy compares historical input charges against a cold summary and cache rebuild',()=>{
  assert.equal(paysBack(series(),price,60000,43000),true);
  assert.equal(paysBack(series(59000),price,60000,43000),false);
  assert.equal(paysBack(series(59000,50000),price,60000,43000),false);
  assert.equal(paysBack(series(),{...price,output:200},60000,43000),false);
  assert.equal(paysBack(series(),price,60000,28000),false);
  assert.equal(paysBack(series(),price,30000,25000),false);
  assert.equal(paysBack(series().slice(1),price,60000,43000),false);
  for(const missing of [{cost:undefined},{usage:undefined},{currency:'USD'},{usage:{inputTokens:60000,outputTokens:50}}]){
    const rows=series();rows[1]={...rows[1],...missing};
    assert.equal(paysBack(rows,price,60000,43000),false);
  }
  const hot=series();hot[0]=series(58000)[0];
  assert.equal(paysBack(hot,price,60000,43000),false);
});

test('unavailable or mismatched prices skip early compression, failures back off and preserve cancellation',async()=>{
  const old=process.env.BOT_COST_COMPACTION;process.env.BOT_COST_COMPACTION='1';
  try{
    const policy=new CostCompaction();
    const nodes=Array.from({length:11},(_,i)=>({seq:i?100-i:1,tokens:i?6000:50}));
    const agent:any={id:'agent',session:{requestHeader:()=>({config:route}),eventAt:(seq:number)=>seq===1?
      {type:'system/message'}:{type:'assistant/message',data:{turn:100-seq,message:{content:[]}}}}};
    const abort=new AbortController();let calls=0,warnings=0;
    const ctx:any={logger:{warn:()=>warnings++},tokenMeter:{measure:()=>({totalTokens:60050,nodes})},
      agentPresets:{serviceFor:()=>({compactRegion:async(start:number,end:number)=>{
        calls++;assert.equal(start,99);assert.equal(end,93);
        if(calls===2)abort.abort();
        throw Error('synthetic failure');
      }})}};
    const stats={price:()=>price,recentUsage:()=>series()};
    await policy.beforeTurn(ctx,agent,{...route,model:'changed'},stats,abort.signal);
    await policy.beforeTurn(ctx,agent,route,{...stats,price:()=>undefined},abort.signal);
    assert.equal(calls,0);
    const run=()=>policy.beforeTurn(ctx,agent,route,stats,abort.signal);
    await run();await run();assert.equal(calls,1);assert.equal(warnings,1);
    for(let i=0;i<4;i++)await run();
    await assert.rejects(run(),/aborted/i);assert.equal(calls,2);
  }finally{
    if(old===undefined)delete process.env.BOT_COST_COMPACTION;else process.env.BOT_COST_COMPACTION=old;
  }
});

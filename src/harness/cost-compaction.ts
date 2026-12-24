import type {Context} from '@deepseek-ai/cordis';
import type {Agent,ModelSelection} from '@deepseek-ai/dsh-agent';
import type {TokenMeasurement} from '@deepseek-ai/dsh-token-meter';
import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import type {} from '@deepseek-ai/dsh-compaction';
import type {StatsService} from '../core/stats.js';
import {estimateCost,type TokenPrice} from '../core/usage-policy.js';

type History=ReturnType<StatsService['recentUsage']>;
type Pricing=Pick<StatsService,'price'|'recentUsage'>;
const HISTORY=4,MIN_INPUT=32_768,FORECAST=4,RESERVE=2048;
export const SUMMARY_TOKENS=1024;

/** Use the cheapest observed input per token. A brief run of expensive misses
 * or a large output alone must not make a summary appear profitable. */
export function paysBack(samples:History,price:TokenPrice,total:number,removed:number):boolean {
  if(samples.length!==HISTORY||total<MIN_INPUT||removed<total/2||removed>total)return false;
  const cold=Math.max(price.input,price.write??0,price.read);
  let observed=cold;
  for(const {cost,usage,currency,outputRate} of samples){
    if(!usage||!cost||currency!==price.currency||outputRate===undefined||usage.cacheReadTokens===undefined)return false;
    const input=usage.inputTokens+usage.cacheReadTokens+(usage.cacheWriteTokens??0);
    if(input<MIN_INPUT)return false;
    // Reprice at today's rates too, so a recently lowered tariff cannot inflate savings.
    const repriced=estimateCost(usage,price);
    if(repriced===undefined)return false;
    observed=Math.min(observed,(cost*1e6-usage.outputTokens*outputRate)/input,
      (repriced*1e6-usage.outputTokens*price.output)/input);
  }
  // Allow a full cold summary prompt, the summary output and a cold first
  // request for the retained tail. Savings must beat that by at least 25%.
  const overhead=(total+RESERVE+total-removed+RESERVE)*cold+SUMMARY_TOKENS*price.output;
  return FORECAST*(removed-RESERVE)*observed>1.25*overhead;
}

/** Use positions, not seq arithmetic. Checkpoints can reorder the surface.
 * End at a final reply, retaining at least three whole turns and 16% of input.
 * compactRegion validates tool pairing and surface stability before replacing it. */
function prefix(agent:Agent,measurement:TokenMeasurement){
  const {nodes,totalTokens}=measurement;
  const first=nodes.length&&agent.session.eventAt(nodes[0].seq)?.type==='system/message'?1:0;
  const turns=new Set<number>();
  let retained=0;
  for(let i=nodes.length-1;i>=first;i--){
    const node=nodes[i],event=agent.session.eventAt(node.seq);
    if(event?.type==='assistant/message'&&!event.data.interrupted&&!event.data.message.content.some(b=>b.type==='tool-call')){
      if(turns.size>=3&&!turns.has(event.data.turn)&&retained>=totalTokens*.16){
        const removed=nodes.slice(first,i+1).reduce((sum,n)=>sum+n.tokens,0);
        return {start:nodes[first].seq,end:node.seq,removed};
      }
      turns.add(event.data.turn);
    }
    retained+=node.tokens;
  }
}

/** Optional early compaction, separate from mandatory pressure/overflow recovery. */
export class CostCompaction {
  private cooldown=0;
  onCompaction(){this.cooldown=HISTORY+1;}
  async beforeTurn(ctx:Context,agent:Agent,selection:Readonly<ModelSelection>,stats:Pricing|undefined,signal:AbortSignal){
    if(process.env.BOT_COST_COMPACTION!=='1'||!stats||signal.aborted)return;
    if(this.cooldown){this.cooldown--;return;}
    try{
      const route=agent.session.requestHeader()?.config;
      if(!route||selection.provider!==route.provider||selection.model!==route.model)return;
      const price=stats.price(route.provider,route.model);
      if(!price)return;
      const samples=stats.recentUsage(agent.id,HISTORY);
      if(samples.length!==HISTORY||samples.some(row=>!row.cost||row.provider!==route.provider||row.model!==route.model))return;
      const measurement=ctx.tokenMeter.measure(agent.session);
      if(measurement.totalTokens<MIN_INPUT)return;
      const span=prefix(agent,measurement);
      if(!span||!paysBack(samples,price,measurement.totalTokens,span.removed))return;
      const backend=ctx.agentPresets.serviceFor(agent,'compaction');
      if(!backend)return;
      this.onCompaction();
      await backend.compactRegion(span.start,span.end,agent,signal);
    }catch{
      signal.throwIfAborted();
      this.onCompaction();
      ctx.logger.warn('Optional bot cost compaction skipped. Keeping normal context pressure handling.');
    }
  }
}

import type {TokenUsage,UsageTask} from './usage.js';
import type {TaskThresholds} from './usage-policy.js';

export interface UsageTotals {
  calls:number;unknownUsageCalls:number;inputTokens:number;outputTokens:number;cacheReadTokens:number;cacheWriteTokens:number;
  reasoningTokens:number;knownTokens:number;unknownCacheReadCalls:number;unknownCacheWriteCalls:number;unknownReasoningCalls:number;
  cacheMeasuredCalls:number;cacheMeasuredReads:number;cacheMeasuredInput:number;cacheHitRate:number|null;
  estimatedCost:Record<string,number>;unknownCostCalls:number;
}
export interface TaskUsage extends UsageTotals, UsageTask {
  botId:string;
  firstAt:number;
  lastAt:number;
  alerts:Array<'calls'|'tokens'|'cost'>;
}
export function usageZero():UsageTotals {
  return {calls:0,unknownUsageCalls:0,inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,
    reasoningTokens:0,knownTokens:0,unknownCacheReadCalls:0,unknownCacheWriteCalls:0,unknownReasoningCalls:0,
    cacheMeasuredCalls:0,cacheMeasuredReads:0,cacheMeasuredInput:0,cacheHitRate:null,estimatedCost:{},unknownCostCalls:0};
}

/** Accumulate the same sample set in both halves of the weighted cache ratio. */
export function addUsage(total:UsageTotals,usage?:TokenUsage,currency?:string,cost?:number):void {
  total.calls++;
  if(currency!==undefined && cost!==undefined)total.estimatedCost[currency]=(total.estimatedCost[currency]??0)+cost;
  else total.unknownCostCalls++;
  if(!usage){total.unknownUsageCalls++;return;}
  const {inputTokens:input,outputTokens:output,cacheReadTokens:read,cacheWriteTokens:write,reasoningTokens:reasoning,totalTokens}=usage;
  total.inputTokens+=input;
  total.outputTokens+=output;
  total.cacheReadTokens+=read??0;
  total.cacheWriteTokens+=write??0;
  total.reasoningTokens+=reasoning??0;
  if(read===undefined)total.unknownCacheReadCalls++;
  if(write===undefined)total.unknownCacheWriteCalls++;
  if(reasoning===undefined)total.unknownReasoningCalls++;
  const knownPrompt=input+(read??0)+(write??0);
  total.knownTokens+=totalTokens??knownPrompt+output;
  const prompt=totalTokens!==undefined?totalTokens-output:write!==undefined?knownPrompt:undefined;
  if(read!==undefined&&prompt!==undefined&&prompt>0&&(write===undefined||knownPrompt===prompt)){
    total.cacheMeasuredCalls++;
    total.cacheMeasuredInput+=prompt;
    total.cacheMeasuredReads+=read;
    total.cacheHitRate=total.cacheMeasuredReads/total.cacheMeasuredInput;
  }
}

export function taskAlerts(task:TaskUsage,limits:TaskThresholds):TaskUsage['alerts'] {
  const reasons:TaskUsage['alerts']=[];
  if(task.calls>=limits.calls)reasons.push('calls');
  if(task.knownTokens>=limits.tokens)reasons.push('tokens');
  if(Object.entries(task.estimatedCost).some(([currency,cost])=>cost>=limits.cost[currency]))reasons.push('cost');
  return reasons;
}
